#region Using declarations
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using NinjaTrader.Cbi;
using NinjaTrader.Data;
using NinjaTrader.NinjaScript;
#endregion

namespace NinjaTrader.NinjaScript.Indicators
{
    /// <summary>
    /// NQBridge: Real-time CME L1 Time & Sales + L2 Depth of Market (DOM) exporter
    /// PLUS free brokerage-feed historical tick backfill via BarsRequest to /api/feeds/ninjatrader-ingest.
    /// Streams newline-delimited JSON over local TCP or UDP to 127.0.0.1:9999
    /// without blocking NinjaTrader's market data thread.
    /// </summary>
    public class NQBridge : Indicator
    {
        private ConcurrentQueue<string> _outboundQueue;
        private CancellationTokenSource _cts;
        private Task _senderTask;
        private long _droppedMessages;
        private int _backfillStarted;

        private const int MaxQueueSize = 50000;
        private const int BackfillBatchSize = 500;
        private static readonly HttpClient _httpClient = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };

        protected override void OnStateChange()
        {
            if (State == State.SetDefaults)
            {
                Description = "Streams real-time CME L1 & L2 orderflow JSON lines + free historical BarsRequest tick backfill to Quant Engine.";
                Name = "NQBridge";
                Calculate = Calculate.OnEachTick;
                IsOverlay = true;
                DisplayInDataBox = false;
                DrawOnPricePanel = false;
                IsSuspendedWhileInactive = false;

                Host = "127.0.0.1";
                Port = 9999;
                UseUdp = false;
                EnableHttpBackfill = true;
                HttpIngestUrl = "http://127.0.0.1:3000/api/feeds/ninjatrader-ingest";
                BackfillDays = 5;
            }
            else if (State == State.DataLoaded)
            {
                _outboundQueue = new ConcurrentQueue<string>();
                _cts = new CancellationTokenSource();
                _droppedMessages = 0;
                _backfillStarted = 0;
                _senderTask = Task.Run(() => SenderLoopAsync(_cts.Token));
            }
            else if (State == State.Realtime)
            {
                if (EnableHttpBackfill &&
                    !string.IsNullOrWhiteSpace(HttpIngestUrl) &&
                    BackfillDays > 0 &&
                    Interlocked.CompareExchange(ref _backfillStarted, 1, 0) == 0)
                {
                    StartHistoricalTickBackfill(_cts != null ? _cts.Token : CancellationToken.None);
                }
            }
            else if (State == State.Terminated)
            {
                try
                {
                    _cts?.Cancel();
                    _senderTask?.Wait(TimeSpan.FromSeconds(2));
                }
                catch
                {
                    // Ignore shutdown timeout exceptions
                }
                finally
                {
                    _cts?.Dispose();
                    _cts = null;
                }
            }
        }

        private void StartHistoricalTickBackfill(CancellationToken token)
        {
            string sym = Instrument.MasterInstrument.Name;
            string ingestUrl = HttpIngestUrl.Trim();
            int days = Math.Max(1, Math.Min(30, BackfillDays));
            DateTime toTime = DateTime.Now;
            DateTime fromTime = toTime.AddDays(-days);

            try
            {
                var barsReq = new BarsRequest(Instrument, fromTime, toTime)
                {
                    BarsPeriod = new BarsPeriod { BarsPeriodType = BarsPeriodType.Tick, Value = 1 },
                    TradingHours = Instrument.MasterInstrument.TradingHours,
                };

                barsReq.Request((request, errorCode, errorMessage) =>
                {
                    try
                    {
                        if (token.IsCancellationRequested || errorCode != ErrorCode.NoError || request == null || request.Bars == null)
                        {
                            request?.Dispose();
                            return;
                        }

                        var ticks = new List<string>(request.Bars.Count);
                        double prevPrice = 0;
                        string prevSide = "B";
                        int count = request.Bars.Count;

                        for (int i = 0; i < count; i++)
                        {
                            double px = request.Bars.GetClose(i);
                            long vol = Math.Max(1, request.Bars.GetVolume(i));
                            double ask = request.Bars.GetAsk(i);
                            double bid = request.Bars.GetBid(i);
                            DateTime t = request.Bars.GetTime(i).ToUniversalTime();
                            long tsMs = new DateTimeOffset(t).ToUnixTimeMilliseconds();

                            string side;
                            if (ask > 0 && px >= ask) side = "B";
                            else if (bid > 0 && px <= bid) side = "S";
                            else if (prevPrice > 0 && px > prevPrice) side = "B";
                            else if (prevPrice > 0 && px < prevPrice) side = "S";
                            else side = prevSide;

                            prevPrice = px;
                            prevSide = side;

                            ticks.Add(string.Format(
                                CultureInfo.InvariantCulture,
                                "{{\"price\":{0},\"size\":{1},\"side\":\"{2}\",\"time\":{3}}}",
                                px,
                                vol,
                                side,
                                tsMs
                            ));
                        }

                        request.Dispose();

                        Task.Run(async () =>
                        {
                            string safeSym = EscapeJson(sym);
                            for (int i = 0; i < ticks.Count && !token.IsCancellationRequested; i += BackfillBatchSize)
                            {
                                int take = Math.Min(BackfillBatchSize, ticks.Count - i);
                                var sb = new StringBuilder(take * 64 + 64);
                                sb.Append("{\"symbol\":\"").Append(safeSym).Append("\",\"trades\":[");
                                for (int j = 0; j < take; j++)
                                {
                                    if (j > 0) sb.Append(',');
                                    sb.Append(ticks[i + j]);
                                }
                                sb.Append("]}");

                                try
                                {
                                    using (var content = new StringContent(sb.ToString(), Encoding.UTF8, "application/json"))
                                    using (var resp = await _httpClient.PostAsync(ingestUrl, content, token))
                                    {
                                        // Best-effort batched backfill; continue on transient errors
                                    }
                                }
                                catch (OperationCanceledException)
                                {
                                    break;
                                }
                                catch
                                {
                                    await Task.Delay(500, token);
                                }
                            }
                        }, token);
                    }
                    catch
                    {
                        try { request?.Dispose(); } catch { }
                    }
                });
            }
            catch
            {
                // Non-blocking: live streaming continues even if brokerage rejects historical tick request
            }
        }

        protected override void OnMarketData(MarketDataEventArgs e)
        {
            if (State != State.Realtime || _outboundQueue == null)
                return;

            string mdType;
            switch (e.MarketDataType)
            {
                case MarketDataType.Last:
                    mdType = "Last";
                    break;
                case MarketDataType.Bid:
                    mdType = "Bid";
                    break;
                case MarketDataType.Ask:
                    mdType = "Ask";
                    break;
                default:
                    return;
            }

            long tsMs = new DateTimeOffset(e.Time.ToUniversalTime()).ToUnixTimeMilliseconds();
            string payload = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"kind\":\"L1\",\"symbol\":\"{0}\",\"type\":\"{1}\",\"price\":{2},\"vol\":{3},\"ts\":{4}}}",
                EscapeJson(Instrument.MasterInstrument.Name),
                mdType,
                e.Price,
                e.Volume,
                tsMs
            );

            EnqueueLine(payload);
        }

        protected override void OnMarketDepth(MarketDepthEventArgs e)
        {
            if (State != State.Realtime || _outboundQueue == null)
                return;

            string side = e.MarketDataType == MarketDataType.Bid ? "Bid" : "Ask";
            string op;
            switch (e.Operation)
            {
                case Operation.Add:
                    op = "Add";
                    break;
                case Operation.Update:
                    op = "Update";
                    break;
                case Operation.Remove:
                    op = "Remove";
                    break;
                default:
                    return;
            }

            long tsMs = new DateTimeOffset(e.Time.ToUniversalTime()).ToUnixTimeMilliseconds();
            string payload = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"kind\":\"L2\",\"symbol\":\"{0}\",\"side\":\"{1}\",\"op\":\"{2}\",\"pos\":{3},\"price\":{4},\"vol\":{5},\"ts\":{6}}}",
                EscapeJson(Instrument.MasterInstrument.Name),
                side,
                op,
                e.Position,
                e.Price,
                e.Volume,
                tsMs
            );

            EnqueueLine(payload);
        }

        private void EnqueueLine(string line)
        {
            if (_outboundQueue.Count >= MaxQueueSize)
            {
                _outboundQueue.TryDequeue(out _);
                Interlocked.Increment(ref _droppedMessages);
            }
            _outboundQueue.Enqueue(line);
        }

        private async Task SenderLoopAsync(CancellationToken token)
        {
            if (UseUdp)
            {
                await RunUdpLoopAsync(token);
            }
            else
            {
                await RunTcpLoopAsync(token);
            }
        }

        private async Task RunTcpLoopAsync(CancellationToken token)
        {
            while (!token.IsCancellationRequested)
            {
                try
                {
                    using (var client = new TcpClient())
                    {
                        client.NoDelay = true;
                        await client.ConnectAsync(Host, Port);
                        using (NetworkStream stream = client.GetStream())
                        using (var writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = false })
                        {
                            int batchCount = 0;
                            while (!token.IsCancellationRequested && client.Connected)
                            {
                                if (_outboundQueue.TryDequeue(out string line))
                                {
                                    await writer.WriteLineAsync(line);
                                    batchCount++;
                                    if (batchCount >= 32 || _outboundQueue.IsEmpty)
                                    {
                                        await writer.FlushAsync();
                                        batchCount = 0;
                                    }
                                }
                                else
                                {
                                    if (batchCount > 0)
                                    {
                                        await writer.FlushAsync();
                                        batchCount = 0;
                                    }
                                    await Task.Delay(2, token);
                                }
                            }
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch
                {
                    try
                    {
                        await Task.Delay(1000, token);
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                }
            }
        }

        private async Task RunUdpLoopAsync(CancellationToken token)
        {
            using (var udp = new UdpClient())
            {
                udp.Connect(Host, Port);
                while (!token.IsCancellationRequested)
                {
                    try
                    {
                        if (_outboundQueue.TryDequeue(out string line))
                        {
                            byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
                            await udp.SendAsync(bytes, bytes.Length);
                        }
                        else
                        {
                            await Task.Delay(2, token);
                        }
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                    catch
                    {
                        await Task.Delay(250, token);
                    }
                }
            }
        }

        private static string EscapeJson(string input)
        {
            if (string.IsNullOrEmpty(input)) return string.Empty;
            return input.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        #region Properties
        [NinjaScriptProperty]
        [Display(Name = "Host", Order = 1, GroupName = "NQBridge Settings")]
        public string Host { get; set; }

        [NinjaScriptProperty]
        [Range(1, 65535)]
        [Display(Name = "Port", Order = 2, GroupName = "NQBridge Settings")]
        public int Port { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Use UDP instead of TCP", Order = 3, GroupName = "NQBridge Settings")]
        public bool UseUdp { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Enable Free Historical Tick Backfill", Order = 4, GroupName = "NQBridge Backfill")]
        public bool EnableHttpBackfill { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "HTTP Ingest URL", Order = 5, GroupName = "NQBridge Backfill")]
        public string HttpIngestUrl { get; set; }

        [NinjaScriptProperty]
        [Range(1, 30)]
        [Display(Name = "Historical Backfill Days", Order = 6, GroupName = "NQBridge Backfill")]
        public int BackfillDays { get; set; }
        #endregion
    }
}
