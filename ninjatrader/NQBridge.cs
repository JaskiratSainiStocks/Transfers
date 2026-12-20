#region Using declarations
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.IO;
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
    /// Streams newline-delimited JSON over local TCP or UDP to 127.0.0.1:9999
    /// without blocking NinjaTrader's market data thread.
    /// </summary>
    public class NQBridge : Indicator
    {
        private ConcurrentQueue<string> _outboundQueue;
        private CancellationTokenSource _cts;
        private Task _senderTask;
        private long _droppedMessages;

        private const int MaxQueueSize = 50000;

        protected override void OnStateChange()
        {
            if (State == State.SetDefaults)
            {
                Description = "Streams real-time CME L1 & L2 orderflow JSON lines to Python Quant Engine.";
                Name = "NQBridge";
                Calculate = Calculate.OnEachTick;
                IsOverlay = true;
                DisplayInDataBox = false;
                DrawOnPricePanel = false;
                IsSuspendedWhileInactive = false;

                Host = "127.0.0.1";
                Port = 9999;
                UseUdp = false;
            }
            else if (State == State.DataLoaded)
            {
                _outboundQueue = new ConcurrentQueue<string>();
                _cts = new CancellationTokenSource();
                _droppedMessages = 0;
                _senderTask = Task.Run(() => SenderLoopAsync(_cts.Token));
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
        #endregion
    }
}
