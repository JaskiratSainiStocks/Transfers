import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { GexSurfacePoint } from '../lib/quantMath';

interface GexHeatmap3DProps {
  surface: GexSurfacePoint[];
  nqSpot: number;
  callWallNq: number | null;
  putWallNq: number | null;
  gammaFlipNq: number | null;
  symbolLabel?: string;
  marketSymbol?: string;
  priceTrail?: number[];
  netGex?: number | null;
  netDex?: number | null;
  vixSpot?: number | null;
  feedModeBadge?: string;
  feedReason?: string;
}

type HeatmapTrailTf = 'live' | '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
type DteHorizon = 'all' | '2' | '7' | '30' | '90';

interface HoveredSpotInfo {
  price: number;
  surfaceGexUsd: number;
  aggregateNetGexUsd: number | null;
  aheadGexUsd: number;
  aheadTargetPrice: number;
  aheadLabel: string;
}

interface AheadSummary {
  aheadGexUsd: number;
  aheadTargetPrice: number;
  direction: 'UP' | 'DOWN' | 'FLAT';
  label: string;
}

type CameraPreset = 'isometric' | 'top' | 'side';

// High-resolution sculpted continuous terrain
const GRID_X = 148;
const GRID_Z = 72;
const X_WIDTH = 22;
const Z_DEPTH = 14;
const MAX_TRAIL_DOTS = 110;
const MAX_FWD_DOTS = 72;
const SPOT_NZ = 0.44; // Middle-front so both historical trail (behind) and upcoming GEX regime (ahead) are clearly visible

// Pre-allocated helpers (zero per-frame GC)
const _color = new THREE.Color();
const _raycaster = new THREE.Raycaster();
const _pointer = new THREE.Vector2();
const _projVec = new THREE.Vector3();
const _dummy = new THREE.Object3D();

function detectSoftwareGl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return false;
    const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(renderer);
  } catch {
    return false;
  }
}

function colorForSignedGex(normSigned: number, out: THREE.Color) {
  const mag = Math.min(Math.abs(normSigned), 1);
  if (mag < 0.015) {
    out.setRGB(0.08, 0.09, 0.11);
    return;
  }
  if (normSigned >= 0) {
    const curved = Math.pow(mag, 0.62);
    // Neutral obsidian -> crisp emerald on +GEX peaks
    out.setRGB(
      0.08 * (1 - curved) + 0.06 * curved,
      0.09 * (1 - curved) + 0.86 * curved,
      0.11 * (1 - curved) + 0.46 * curved,
    );
  } else {
    const curved = Math.pow(mag, 0.54);
    // Neutral obsidian -> vivid crimson-red on -GEX valleys
    out.setRGB(
      0.08 * (1 - curved) + 0.96 * curved,
      0.09 * (1 - curved) + 0.12 * curved,
      0.11 * (1 - curved) + 0.24 * curved,
    );
  }
}

function fmtUsdMillions(v: number): string {
  const m = v / 1_000_000;
  return `${m >= 0 ? '+' : ''}${m.toFixed(2)}M`;
}

function fmtCompactStrike(s: number): string {
  if (Math.abs(s) >= 1000) return s.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (Math.abs(s) >= 50) return s.toFixed(1);
  return s.toFixed(2);
}

function createAxisLabelSprite(
  text: string,
  color = '#94a3b8',
  scaleX = 2.6,
  scaleY = 0.66,
): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = '600 24px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleX, scaleY, 1);
  return sprite;
}

export function GexHeatmap3D({
  surface,
  nqSpot,
  callWallNq,
  putWallNq,
  gammaFlipNq,
  symbolLabel = 'NQ',
  marketSymbol,
  priceTrail = [],
  netGex = null,
  netDex = null,
  vixSpot = null,
  feedModeBadge,
  feedReason,
}: GexHeatmap3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const spotTagRef = useRef<HTMLDivElement | null>(null);
  const [webglError, setWebglError] = useState<string>('');
  const [controlsCollapsed, setControlsCollapsed] = useState(false);
  const [preset, setPreset] = useState<CameraPreset>('isometric');
  const [hoveredPoint, setHoveredPoint] = useState<GexSurfacePoint | null>(null);
  const [hoveredSpot, setHoveredSpot] = useState<HoveredSpotInfo | null>(null);
  const [aheadSummary, setAheadSummary] = useState<AheadSummary | null>(null);
  const [heightBoost, setHeightBoost] = useState<number>(1.35);
  const [sharpness, setSharpness] = useState<number>(1.5);
  const [trailTf, setTrailTf] = useState<HeatmapTrailTf>('live');
  const [dteHorizon, setDteHorizon] = useState<DteHorizon>('all');
  const [tfCloseTrail, setTfCloseTrail] = useState<number[]>([]);

  const resolvedApiSymbol = useMemo(() => {
    const raw = (marketSymbol || symbolLabel || 'NQ').split(' ')[0].trim().toUpperCase();
    return raw || 'NQ';
  }, [marketSymbol, symbolLabel]);

  useEffect(() => {
    if (trailTf === 'live' || symbolLabel.includes('REPLAY')) {
      setTfCloseTrail([]);
      return;
    }
    let cancelled = false;
    const loadTrail = async () => {
      try {
        const res = await fetch(
          `/api/orderflow/candles?symbol=${encodeURIComponent(resolvedApiSymbol)}&timeframe=${trailTf}&limit=64`,
        );
        if (!res.ok) return;
        const json = await res.json();
        if (cancelled || !Array.isArray(json?.candles)) return;
        const closes = json.candles
          .map((c: { c?: number }) => Number(c?.c || 0))
          .filter((px: number) => Number.isFinite(px) && px > 0);
        if (closes.length >= 2) {
          setTfCloseTrail(closes);
        }
      } catch {
        // retain prior trail
      }
    };
    void loadTrail();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadTrail();
    }, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [trailTf, resolvedApiSymbol, symbolLabel]);

  const effectiveSurface = useMemo(() => {
    if (dteHorizon === 'all' || !surface.length) return surface;
    const maxDte = Number(dteHorizon);
    const filtered = surface.filter((p) => Number.isFinite(p.dte_days) && p.dte_days <= maxDte);
    return filtered.length >= 4 ? filtered : surface;
  }, [surface, dteHorizon]);

  const effectiveTrail = useMemo(() => {
    if (trailTf !== 'live' && tfCloseTrail.length >= 2) return tfCloseTrail;
    return priceTrail;
  }, [trailTf, tfCloseTrail, priceTrail]);

  const dataRef = useRef({
    surface: effectiveSurface,
    nqSpot,
    callWallNq,
    putWallNq,
    gammaFlipNq,
    heightBoost,
    sharpness,
    priceTrail: effectiveTrail,
    netGex,
  });
  dataRef.current = {
    surface: effectiveSurface,
    nqSpot,
    callWallNq,
    putWallNq,
    gammaFlipNq,
    heightBoost,
    sharpness,
    priceTrail: effectiveTrail,
    netGex,
  };

  const sceneRefs = useRef<{
    renderer?: THREE.WebGLRenderer;
    scene?: THREE.Scene;
    camera?: THREE.PerspectiveCamera;
    controls?: OrbitControls;
    surfaceMesh?: THREE.Mesh;
    wireMesh?: THREE.Mesh;
    trailLineTop?: THREE.Line;
    trailLineBottom?: THREE.Line;
    trailTubeTop?: THREE.Mesh;
    trailTubeBottom?: THREE.Mesh;
    forwardDotsTop?: THREE.InstancedMesh;
    forwardDotsBottom?: THREE.InstancedMesh;
    fwdDashedTop?: THREE.Line;
    fwdDashedBottom?: THREE.Line;
    fwdRingTop?: THREE.Mesh;
    fwdRingBottom?: THREE.Mesh;
    spotBeaconPin?: THREE.Mesh;
    spotSphereMesh?: THREE.Mesh;
    spotRingMesh?: THREE.Mesh;
    spotHitProxy?: THREE.Mesh;
    spotPlane?: THREE.Mesh;
    spotRidgeLine?: THREE.Line;
    callWallLine?: THREE.Mesh;
    putWallLine?: THREE.Mesh;
    flipLine?: THREE.Mesh;
    activePoints: GexSurfacePoint[];
    minStrike: number;
    maxStrike: number;
    exps: string[];
    isSoftwareGl: boolean;
    camTargetPos: THREE.Vector3;
    camTargetLook: THREE.Vector3;
    animatingCam: boolean;
    spotAnchor3D: THREE.Vector3;
    spotAnchorVisible: boolean;
    spotSurfaceGexUsd: number;
    aheadInfo: AheadSummary;
    spotHovered: boolean;
    requestRender: () => void;
    updateSurfaceFromData: () => void;
  }>({
    activePoints: [],
    minStrike: 0,
    maxStrike: 1,
    exps: [],
    isSoftwareGl: false,
    camTargetPos: new THREE.Vector3(16.0, 8.2, 21.0),
    camTargetLook: new THREE.Vector3(0, -0.35, 0),
    animatingCam: false,
    spotAnchor3D: new THREE.Vector3(0, 4.0, (SPOT_NZ - 0.5) * Z_DEPTH),
    spotAnchorVisible: false,
    spotSurfaceGexUsd: 0,
    aheadInfo: { aheadGexUsd: 0, aheadTargetPrice: 0, direction: 'FLAT', label: 'Neutral' },
    spotHovered: false,
    requestRender: () => {},
    updateSurfaceFromData: () => {},
  });

  const surfaceStats = useMemo(() => {
    const exps = [...new Set(effectiveSurface.map((p) => p.expiration))].sort();
    const strikes = [...new Set(effectiveSurface.map((p) => p.nq_strike))].sort((a, b) => a - b);
    return { exps, strikes };
  }, [effectiveSurface]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGl();
    sceneRefs.current.isSoftwareGl = isSoftwareGl;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: isSoftwareGl ? 'low-power' : 'high-performance',
      });
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL unavailable');
      return;
    }

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 380);
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.14;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x090b0f);
    scene.fog = new THREE.Fog(0x090b0f, 46, 108);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 150);
    camera.position.set(16.0, 8.2, 21.0);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.minDistance = 8;
    controls.maxDistance = 44;
    controls.minPolarAngle = 0.08;
    controls.maxPolarAngle = Math.PI * 0.86;
    controls.target.set(0, -0.35, 0);

    const hemi = new THREE.HemisphereLight(0xe2e8f0, 0x4c0519, 0.72);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
    keyLight.position.set(14, 24, 14);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xcbd5e1, 0.45);
    rimLight.position.set(-16, 10, -14);
    scene.add(rimLight);

    const underLight = new THREE.DirectionalLight(0xff3b5c, 1.85);
    underLight.position.set(6, -24, 16);
    scene.add(underLight);

    const underFill = new THREE.DirectionalLight(0xfb7185, 0.9);
    underFill.position.set(-14, -18, -14);
    scene.add(underFill);

    const grid = new THREE.GridHelper(26, 26, 0x334155, 0x162032);
    grid.position.y = 0;
    const gridMats = Array.isArray(grid.material) ? grid.material : [grid.material];
    for (const m of gridMats) {
      m.transparent = true;
      m.opacity = 0.32;
      m.depthWrite = false;
    }
    scene.add(grid);

    const zeroPlaneGeo = new THREE.PlaneGeometry(X_WIDTH + 1.2, Z_DEPTH + 1.2);
    zeroPlaneGeo.rotateX(-Math.PI / 2);
    const zeroPlaneMat = new THREE.MeshBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.09,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const zeroPlane = new THREE.Mesh(zeroPlaneGeo, zeroPlaneMat);
    zeroPlane.position.y = 0;
    scene.add(zeroPlane);

    // Calibrated perimeter rail frame on y = 0 + Y-axis vertical mast
    const hw = X_WIDTH * 0.5;
    const hd = Z_DEPTH * 0.5;
    const framePts = [
      new THREE.Vector3(-hw, 0, hd),
      new THREE.Vector3(hw, 0, hd),
      new THREE.Vector3(hw, 0, hd),
      new THREE.Vector3(hw, 0, -hd),
      new THREE.Vector3(hw, 0, -hd),
      new THREE.Vector3(-hw, 0, -hd),
      new THREE.Vector3(-hw, 0, -hd),
      new THREE.Vector3(-hw, 0, hd),
      // Back-left vertical $M GEX mast
      new THREE.Vector3(-hw, -5.5, -hd),
      new THREE.Vector3(-hw, 6.2, -hd),
    ];
    const frameGeo = new THREE.BufferGeometry().setFromPoints(framePts);
    const frameMat = new THREE.LineBasicMaterial({ color: 0x334155, transparent: true, opacity: 0.72 });
    const frameLines = new THREE.LineSegments(frameGeo, frameMat);
    scene.add(frameLines);

    const axisLabelsGroup = new THREE.Group();
    scene.add(axisLabelsGroup);
    const clearAxisLabels = () => {
      for (const child of [...axisLabelsGroup.children]) {
        axisLabelsGroup.remove(child);
        if (child instanceof THREE.Sprite) {
          const mat = child.material as THREE.SpriteMaterial;
          mat.map?.dispose();
          mat.dispose();
        }
      }
    };

    // High-resolution continuous GEX terrain surface (148 x 72)
    const vertCount = GRID_X * GRID_Z;
    const positions = new Float32Array(vertCount * 3);
    const colors = new Float32Array(vertCount * 3);
    const indices: number[] = [];

    for (let iz = 0; iz < GRID_Z; iz++) {
      for (let ix = 0; ix < GRID_X; ix++) {
        const idx = iz * GRID_X + ix;
        const x = (ix / (GRID_X - 1) - 0.5) * X_WIDTH;
        const z = (iz / (GRID_Z - 1) - 0.5) * Z_DEPTH;
        positions[idx * 3] = x;
        positions[idx * 3 + 1] = 0;
        positions[idx * 3 + 2] = z;
        colors[idx * 3] = 0.1;
        colors[idx * 3 + 1] = 0.2;
        colors[idx * 3 + 2] = 0.3;
      }
    }

    for (let iz = 0; iz < GRID_Z - 1; iz++) {
      for (let ix = 0; ix < GRID_X - 1; ix++) {
        const a = iz * GRID_X + ix;
        const b = a + 1;
        const c = (iz + 1) * GRID_X + ix;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    const surfaceGeo = new THREE.BufferGeometry();
    surfaceGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    surfaceGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    surfaceGeo.setIndex(indices);
    surfaceGeo.computeVertexNormals();

    const surfaceMat = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      roughness: 0.28,
      metalness: 0.08,
      clearcoat: 0.22,
      clearcoatRoughness: 0.34,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
      depthWrite: true,
    });
    const surfaceMesh = new THREE.Mesh(surfaceGeo, surfaceMat);
    surfaceMesh.frustumCulled = false;
    scene.add(surfaceMesh);

    const wireMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      wireframe: true,
      transparent: true,
      opacity: 0.045,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const wireMesh = new THREE.Mesh(surfaceGeo, wireMat);
    wireMesh.frustumCulled = false;
    scene.add(wireMesh);

    // 1. SOLID Purple Historical Price Path (Visible BOTH from TOP above +GEX & BOTTOM below -GEX)
    const trailMatSolid = new THREE.LineBasicMaterial({
      color: 0xe879f9,
      transparent: true,
      opacity: 0.98,
    });
    const trailTubeMat = new THREE.MeshStandardMaterial({
      color: 0xf0abfc,
      emissive: 0xa855f7,
      emissiveIntensity: 1.05,
      roughness: 0.2,
      metalness: 0.1,
    });
    const trailLineTopGeo = new THREE.BufferGeometry();
    const trailLineBottomGeo = new THREE.BufferGeometry();
    const trailLineTop = new THREE.Line(trailLineTopGeo, trailMatSolid);
    const trailLineBottom = new THREE.Line(trailLineBottomGeo, trailMatSolid);
    trailLineTop.visible = false;
    trailLineBottom.visible = false;
    scene.add(trailLineTop);
    scene.add(trailLineBottom);

    const trailTubeTop = new THREE.Mesh(new THREE.BufferGeometry(), trailTubeMat);
    const trailTubeBottom = new THREE.Mesh(new THREE.BufferGeometry(), trailTubeMat);
    trailTubeTop.visible = false;
    trailTubeBottom.visible = false;
    scene.add(trailTubeTop);
    scene.add(trailTubeBottom);

    // 2. DOTTED Projected Forward Trajectory Path + Target Rings (Visible BOTH from TOP & BOTTOM)
    const fwdDotGeo = new THREE.SphereGeometry(0.11, 10, 10);
    const fwdDotMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0x38bdf8,
      emissiveIntensity: 0.9,
      roughness: 0.2,
      metalness: 0.1,
    });
    const forwardDotsTop = new THREE.InstancedMesh(fwdDotGeo, fwdDotMat, MAX_FWD_DOTS);
    forwardDotsTop.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    forwardDotsTop.frustumCulled = false;
    forwardDotsTop.count = 0;
    scene.add(forwardDotsTop);

    const forwardDotsBottom = new THREE.InstancedMesh(fwdDotGeo, fwdDotMat, MAX_FWD_DOTS);
    forwardDotsBottom.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    forwardDotsBottom.frustumCulled = false;
    forwardDotsBottom.count = 0;
    scene.add(forwardDotsBottom);

    const fwdDashedMat = new THREE.LineDashedMaterial({
      color: 0x38bdf8,
      dashSize: 0.42,
      gapSize: 0.3,
      transparent: true,
      opacity: 0.95,
    });
    const fwdDashedTop = new THREE.Line(new THREE.BufferGeometry(), fwdDashedMat);
    const fwdDashedBottom = new THREE.Line(new THREE.BufferGeometry(), fwdDashedMat);
    fwdDashedTop.visible = false;
    fwdDashedBottom.visible = false;
    scene.add(fwdDashedTop);
    scene.add(fwdDashedBottom);

    const fwdRingGeo = new THREE.RingGeometry(0.32, 0.48, 32);
    fwdRingGeo.rotateX(-Math.PI / 2);
    const fwdRingMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const fwdRingTop = new THREE.Mesh(fwdRingGeo, fwdRingMat);
    const fwdRingBottom = new THREE.Mesh(fwdRingGeo, fwdRingMat);
    fwdRingTop.visible = false;
    fwdRingBottom.visible = false;
    scene.add(fwdRingTop);
    scene.add(fwdRingBottom);

    // 3. Big Bright Purple Live Spot Sphere + Vertical Beacon Column (spans bottom-to-top)
    const spotBeaconGeo = new THREE.CylinderGeometry(0.055, 0.055, 1, 12);
    const spotBeaconMat = new THREE.MeshBasicMaterial({
      color: 0xd8b4fe,
      transparent: true,
      opacity: 0.85,
    });
    const spotBeaconPin = new THREE.Mesh(spotBeaconGeo, spotBeaconMat);
    spotBeaconPin.visible = false;
    scene.add(spotBeaconPin);

    const spotSphereGeo = new THREE.SphereGeometry(0.32, 32, 32);
    const spotSphereMat = new THREE.MeshStandardMaterial({
      color: 0xe9d5ff,
      emissive: 0x9333ea,
      emissiveIntensity: 0.95,
      roughness: 0.16,
      metalness: 0.15,
    });
    const spotSphereMesh = new THREE.Mesh(spotSphereGeo, spotSphereMat);
    spotSphereMesh.visible = false;
    scene.add(spotSphereMesh);

    const spotRingGeo = new THREE.RingGeometry(0.46, 0.62, 48);
    spotRingGeo.rotateX(-Math.PI / 2);
    const spotRingMat = new THREE.MeshBasicMaterial({
      color: 0xc084fc,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const spotRingMesh = new THREE.Mesh(spotRingGeo, spotRingMat);
    spotRingMesh.visible = false;
    scene.add(spotRingMesh);

    const spotHitGeo = new THREE.SphereGeometry(0.85, 16, 16);
    const spotHitMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const spotHitProxy = new THREE.Mesh(spotHitGeo, spotHitMat);
    spotHitProxy.visible = false;
    scene.add(spotHitProxy);

    // Vertical spot slice across the whole expiration axis
    const spotGeo = new THREE.PlaneGeometry(Z_DEPTH + 1.4, 14.5);
    spotGeo.rotateY(Math.PI / 2);
    const spotMat = new THREE.MeshBasicMaterial({
      color: 0xa855f7,
      transparent: true,
      opacity: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const spotPlane = new THREE.Mesh(spotGeo, spotMat);
    spotPlane.position.set(0, 0, 0);
    spotPlane.visible = false;
    scene.add(spotPlane);

    const spotLinePos = new Float32Array(GRID_Z * 3);
    const spotLineGeo = new THREE.BufferGeometry();
    spotLineGeo.setAttribute('position', new THREE.BufferAttribute(spotLinePos, 3));
    const spotLineMat = new THREE.LineBasicMaterial({ color: 0xc084fc, transparent: true, opacity: 0.65 });
    const spotRidgeLine = new THREE.Line(spotLineGeo, spotLineMat);
    spotRidgeLine.visible = false;
    scene.add(spotRidgeLine);

    const wallGeos: THREE.BufferGeometry[] = [];
    const wallMats: THREE.Material[] = [];
    const createWallStrip = (hex: number) => {
      const geo = new THREE.BoxGeometry(0.14, 0.1, Z_DEPTH + 0.8);
      const mat = new THREE.MeshBasicMaterial({ color: hex });
      wallGeos.push(geo);
      wallMats.push(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.y = 0.03;
      mesh.visible = false;
      scene.add(mesh);
      return mesh;
    };

    const callWallLine = createWallStrip(0x10b981);
    const putWallLine = createWallStrip(0xf43f5e);
    const flipLine = createWallStrip(0xf59e0b);

    let rafId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTime = performance.now();

    const updateSurfaceFromData = () => {
      const {
        surface: pts,
        nqSpot: curSpot,
        callWallNq: cw,
        putWallNq: pw,
        gammaFlipNq: gf,
        heightBoost: boost,
        sharpness: sharp,
        priceTrail: rawTrail,
      } = dataRef.current;

      if (!pts.length) {
        surfaceMesh.visible = false;
        wireMesh.visible = false;
        trailLineTop.visible = false;
        trailLineBottom.visible = false;
        trailTubeTop.visible = false;
        trailTubeBottom.visible = false;
        forwardDotsTop.visible = false;
        forwardDotsBottom.visible = false;
        fwdDashedTop.visible = false;
        fwdDashedBottom.visible = false;
        fwdRingTop.visible = false;
        fwdRingBottom.visible = false;
        spotBeaconPin.visible = false;
        spotSphereMesh.visible = false;
        spotRingMesh.visible = false;
        spotHitProxy.visible = false;
        spotPlane.visible = false;
        spotRidgeLine.visible = false;
        callWallLine.visible = false;
        putWallLine.visible = false;
        flipLine.visible = false;
        sceneRefs.current.spotAnchorVisible = false;
        sceneRefs.current.activePoints = [];
        return;
      }

      surfaceMesh.visible = true;
      wireMesh.visible = true;

      const exps = [...new Set(pts.map((p) => p.expiration))].sort();
      const strikes = pts.map((p) => p.nq_strike);
      const minStrike = Math.min(...strikes);
      const maxStrike = Math.max(...strikes);
      const strikeSpan = Math.max(maxStrike - minStrike, 1);

      let maxPosGex = 1;
      let maxNegGex = 1;
      for (const p of pts) {
        if (p.net_gex > maxPosGex) maxPosGex = p.net_gex;
        if (p.net_gex < 0 && -p.net_gex > maxNegGex) maxNegGex = -p.net_gex;
      }
      const symScale = Math.max(maxPosGex, maxNegGex, 1);

      sceneRefs.current.activePoints = pts;
      sceneRefs.current.minStrike = minStrike;
      sceneRefs.current.maxStrike = maxStrike;
      sceneRefs.current.exps = exps;

      const normSamples = pts.map((p) => {
        const nx = (p.nq_strike - minStrike) / strikeSpan;
        const nz = exps.length <= 1 ? 0.5 : exps.indexOf(p.expiration) / (exps.length - 1);
        const val = Math.max(-1, Math.min(1, p.net_gex / symScale));
        return { nx, nz, val, rawGex: p.net_gex };
      });

      const uniqueStrikeCount = Math.max(new Set(strikes).size, 4);
      const strikeStep = 1 / Math.max(uniqueStrikeCount - 1, 4);
      const expStep = 1 / Math.max(exps.length - 1, 2);
      const bwScale = 1.5 / Math.max(sharp, 0.5);
      const sigmaX = Math.max(strikeStep * 0.68 * bwScale, 0.0085);
      const sigmaZ = Math.max(expStep * 0.5 * bwScale, 0.034);
      const inv2SigmaX2 = 1 / (2 * sigmaX * sigmaX);
      const inv2SigmaZ2 = 1 / (2 * sigmaZ * sigmaZ);
      const cutoffX = Math.max(sigmaX * 4.5, 0.085);
      const cutoffZ = Math.max(sigmaZ * 4.5, 0.25);
      const peakPower = Math.min(1.18, Math.max(0.68, 0.68 + sharp * 0.14));

      const sampleSmoothField = (nx: number, nz: number) => {
        let wSum = 0;
        let vSum = 0;
        let rawSum = 0;
        for (let k = 0; k < normSamples.length; k++) {
          const s = normSamples[k];
          const dx = nx - s.nx;
          if (dx > cutoffX || dx < -cutoffX) continue;
          const dz = nz - s.nz;
          if (dz > cutoffZ || dz < -cutoffZ) continue;
          const w = Math.exp(-(dx * dx * inv2SigmaX2 + dz * dz * inv2SigmaZ2));
          wSum += w;
          vSum += w * s.val;
          rawSum += w * s.rawGex;
        }
        const normSigned = wSum > 1e-8 ? vSum / wSum : 0;
        const rawGex = wSum > 1e-8 ? rawSum / wSum : 0;
        const mag = Math.pow(Math.min(Math.abs(normSigned), 1), peakPower);
        const y = Math.sign(normSigned) * mag * 5.8 * boost;
        return { y, normSigned, rawGex };
      };

      const posAttr = surfaceGeo.attributes.position as THREE.BufferAttribute;
      const colAttr = surfaceGeo.attributes.color as THREE.BufferAttribute;

      let terrainMaxY = 0.6;
      let terrainMinY = -0.6;
      for (let iz = 0; iz < GRID_Z; iz++) {
        const nz = iz / (GRID_Z - 1);
        for (let ix = 0; ix < GRID_X; ix++) {
          const nx = ix / (GRID_X - 1);
          const idx = iz * GRID_X + ix;
          const { y, normSigned } = sampleSmoothField(nx, nz);
          if (y > terrainMaxY) terrainMaxY = y;
          if (y < terrainMinY) terrainMinY = y;
          posAttr.setY(idx, y);
          colorForSignedGex(normSigned, _color);
          colAttr.setXYZ(idx, _color.r, _color.g, _color.b);
        }
      }

      posAttr.needsUpdate = true;
      colAttr.needsUpdate = true;
      surfaceGeo.computeVertexNormals();
      surfaceGeo.computeBoundingSphere();

      const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
      const mapStrikeToX = (s: number) => (clamp01((s - minStrike) / strikeSpan) - 0.5) * X_WIDTH;

      // 1. SOLID Historical Purple Path ("Where Price Came From": nz = 0.04 -> SPOT_NZ = 0.44)
      // Rendered BOTH above the positive terrain envelope AND below the negative terrain envelope!
      const cleanTrail = (rawTrail || []).filter((p) => Number.isFinite(p) && p > 0);
      if (curSpot > 0) {
        if (cleanTrail.length === 0 || Math.abs(cleanTrail[cleanTrail.length - 1] - curSpot) > 1e-6) {
          cleanTrail.push(curSpot);
        }
      }

      if (cleanTrail.length >= 2) {
        const topPts: THREE.Vector3[] = [];
        const botPts: THREE.Vector3[] = [];
        const len = cleanTrail.length;
        for (let i = 0; i < len; i++) {
          const u = i / (len - 1);
          const nx = clamp01((cleanTrail[i] - minStrike) / strikeSpan);
          const nz = 0.04 + u * (SPOT_NZ - 0.04);
          const { y } = sampleSmoothField(nx, nz);
          const x = (nx - 0.5) * X_WIDTH;
          const z = (nz - 0.5) * Z_DEPTH;
          // Stay visibly clear above terrain on top, AND visibly clear below terrain on bottom
          const yTop = Math.max(y, 0) + 0.36;
          const yBot = Math.min(y, 0) - 0.36;
          topPts.push(new THREE.Vector3(x, yTop, z));
          botPts.push(new THREE.Vector3(x, yBot, z));
        }

        const curveTop = new THREE.CatmullRomCurve3(topPts);
        const curveBot = new THREE.CatmullRomCurve3(botPts);
        const sampledTop = curveTop.getPoints(Math.min(MAX_TRAIL_DOTS, Math.max(48, len * 3)));
        const sampledBot = curveBot.getPoints(Math.min(MAX_TRAIL_DOTS, Math.max(48, len * 3)));

        trailLineTop.geometry.dispose();
        trailLineTop.geometry = new THREE.BufferGeometry().setFromPoints(sampledTop);
        trailLineTop.visible = true;

        trailLineBottom.geometry.dispose();
        trailLineBottom.geometry = new THREE.BufferGeometry().setFromPoints(sampledBot);
        trailLineBottom.visible = true;

        trailTubeTop.geometry.dispose();
        trailTubeTop.geometry = new THREE.TubeGeometry(curveTop, 64, 0.058, 8, false);
        trailTubeTop.visible = true;

        trailTubeBottom.geometry.dispose();
        trailTubeBottom.geometry = new THREE.TubeGeometry(curveBot, 64, 0.058, 8, false);
        trailTubeBottom.visible = true;
      } else {
        trailLineTop.visible = false;
        trailLineBottom.visible = false;
        trailTubeTop.visible = false;
        trailTubeBottom.visible = false;
      }

      // 2. Live Spot Beacon + DOTTED Projected Forward Path (aligned strictly with true Net GEX sign & Spot Strike aggregate)
      if (curSpot > 0) {
        const spotNx = clamp01((curSpot - minStrike) / strikeSpan);
        const spotX = (spotNx - 0.5) * X_WIDTH;
        const spotZ = (SPOT_NZ - 0.5) * Z_DEPTH;

        // Aggregate Spot-Strike GEX across ALL active expirations at curSpot (plus slice value at SPOT_NZ)
        let spotColW = 0;
        let spotColSum = 0;
        let spotColYWeighted = 0;
        for (const s of normSamples) {
          const dx = spotNx - s.nx;
          if (dx > cutoffX || dx < -cutoffX) continue;
          const w = Math.exp(-(dx * dx * inv2SigmaX2));
          spotColW += w;
          spotColSum += w * s.rawGex;
          spotColYWeighted += w * s.val;
        }
        const { y: sliceY, rawGex: sliceRawGex } = sampleSmoothField(spotNx, SPOT_NZ);
        const spotAggregateRawGex = spotColW > 1e-8 ? spotColSum / spotColW : sliceRawGex;
        const aggNet = dataRef.current.netGex;
        const isNegSpotRegime = aggNet !== null && Number.isFinite(aggNet) ? aggNet < 0 : spotAggregateRawGex < 0;

        // Compute representative signed elevation from both Spot slice and full strike column so Spot beacon never floats in green +Y when regime is -GEX
        const colNorm = spotColW > 1e-8 ? spotColYWeighted / spotColW : 0;
        const colSignedY = Math.sign(colNorm) * Math.pow(Math.min(Math.abs(colNorm), 1), peakPower) * 5.8 * boost;
        const effectiveSpotY = isNegSpotRegime ? Math.min(sliceY, colSignedY, -0.2) : Math.max(sliceY, colSignedY, 0.2);

        const spotYTop = Math.max(sliceY, 0) + 0.45;
        const spotYBot = Math.min(sliceY, isNegSpotRegime ? effectiveSpotY : 0) - 0.45;
        const pinHeight = Math.max(spotYTop - spotYBot, 1.4);

        const regimeColorHex = isNegSpotRegime ? 0xf43f5e : 0x10b981;
        const regimeSphereHex = isNegSpotRegime ? 0xfecdd3 : 0xd1fae5;
        const regimeEmissiveHex = isNegSpotRegime ? 0xe11d48 : 0x059669;
        spotBeaconMat.color.setHex(regimeColorHex);
        spotRingMat.color.setHex(regimeColorHex);
        spotPlane.material = spotMat;
        spotMat.color.setHex(regimeColorHex);
        spotLineMat.color.setHex(regimeColorHex);
        spotSphereMat.color.setHex(regimeSphereHex);
        spotSphereMat.emissive.setHex(regimeEmissiveHex);

        spotBeaconPin.position.set(spotX, (spotYTop + spotYBot) * 0.5, spotZ);
        spotBeaconPin.scale.set(1, pinHeight, 1);
        spotBeaconPin.visible = true;

        const sphereY = isNegSpotRegime ? spotYBot : spotYTop;
        spotSphereMesh.position.set(spotX, sphereY, spotZ);
        spotSphereMesh.visible = true;

        spotRingMesh.position.set(spotX, sphereY, spotZ);
        spotRingMesh.visible = true;

        spotHitProxy.position.set(spotX, sphereY, spotZ);
        spotHitProxy.visible = true;

        spotPlane.position.x = spotX;
        spotPlane.visible = true;

        const lineAttr = spotLineGeo.attributes.position as THREE.BufferAttribute;
        for (let iz = 0; iz < GRID_Z; iz++) {
          const nz = iz / (GRID_Z - 1);
          const z = (nz - 0.5) * Z_DEPTH;
          const { y } = sampleSmoothField(spotNx, nz);
          lineAttr.setXYZ(iz, spotX, y + (y >= 0 ? 0.08 : -0.08), z);
        }
        lineAttr.needsUpdate = true;
        spotRidgeLine.visible = true;

        // Momentum drift projection ahead of live spot
        const recent = cleanTrail.slice(-14);
        let momentumMove = 0;
        if (recent.length >= 3) {
          const firstHalf = recent.slice(0, Math.floor(recent.length / 2));
          const secondHalf = recent.slice(Math.floor(recent.length / 2));
          const avg1 = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
          const avg2 = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;
          momentumMove = (avg2 - avg1) * 2.2;
        }
        const maxDrift = curSpot * 0.02;
        const clampedDrift = Math.max(-maxDrift, Math.min(maxDrift, momentumMove));
        const aheadTargetPrice = Math.max(minStrike, Math.min(maxStrike, curSpot + clampedDrift));
        const targetNx = clamp01((aheadTargetPrice - minStrike) / strikeSpan);
        const direction: AheadSummary['direction'] =
          clampedDrift > curSpot * 0.0008 ? 'UP' : clampedDrift < -curSpot * 0.0008 ? 'DOWN' : 'FLAT';

        const fwdDotCount = 24;
        forwardDotsTop.count = fwdDotCount;
        forwardDotsBottom.count = fwdDotCount;
        const fwdTopPts: THREE.Vector3[] = [new THREE.Vector3(spotX, spotYTop, spotZ)];
        const fwdBotPts: THREE.Vector3[] = [new THREE.Vector3(spotX, spotYBot, spotZ)];
        let aheadGexSum = 0;

        for (let i = 0; i < fwdDotCount; i++) {
          const u = (i + 1) / fwdDotCount;
          const nx = spotNx + (targetNx - spotNx) * u;
          const nz = SPOT_NZ + (0.96 - SPOT_NZ) * u;
          const x = (nx - 0.5) * X_WIDTH;
          const z = (nz - 0.5) * Z_DEPTH;
          const { y, normSigned, rawGex: fwdRaw } = sampleSmoothField(nx, nz);
          aheadGexSum += fwdRaw;

          const yTop = Math.max(y, 0) + 0.36;
          const yBot = Math.min(y, 0) - 0.36;
          fwdTopPts.push(new THREE.Vector3(x, yTop, z));
          fwdBotPts.push(new THREE.Vector3(x, yBot, z));

          if (normSigned >= 0) _color.setHex(0x10b981);
          else _color.setHex(0xf43f5e);

          _dummy.rotation.set(0, 0, 0);
          const s = 0.85 + (1 - u) * 0.25;
          _dummy.scale.set(s, s, s);

          _dummy.position.set(x, yTop, z);
          _dummy.updateMatrix();
          forwardDotsTop.setMatrixAt(i, _dummy.matrix);
          forwardDotsTop.setColorAt(i, _color);

          _dummy.position.set(x, yBot, z);
          _dummy.updateMatrix();
          forwardDotsBottom.setMatrixAt(i, _dummy.matrix);
          forwardDotsBottom.setColorAt(i, _color);
        }

        forwardDotsTop.instanceMatrix.needsUpdate = true;
        if (forwardDotsTop.instanceColor) forwardDotsTop.instanceColor.needsUpdate = true;
        forwardDotsTop.visible = true;

        forwardDotsBottom.instanceMatrix.needsUpdate = true;
        if (forwardDotsBottom.instanceColor) forwardDotsBottom.instanceColor.needsUpdate = true;
        forwardDotsBottom.visible = true;

        fwdDashedTop.geometry.dispose();
        fwdDashedTop.geometry = new THREE.BufferGeometry().setFromPoints(fwdTopPts);
        fwdDashedTop.computeLineDistances();
        fwdDashedTop.visible = true;

        fwdDashedBottom.geometry.dispose();
        fwdDashedBottom.geometry = new THREE.BufferGeometry().setFromPoints(fwdBotPts);
        fwdDashedBottom.computeLineDistances();
        fwdDashedBottom.visible = true;

        const aheadAvgGex = aheadGexSum / fwdDotCount;
        const { y: endY } = sampleSmoothField(targetNx, 0.96);
        const targetX = (targetNx - 0.5) * X_WIDTH;
        const targetZ = (0.96 - 0.5) * Z_DEPTH;
        fwdRingMat.color.setHex(aheadAvgGex >= 0 ? 0x10b981 : 0xf43f5e);

        fwdRingTop.position.set(targetX, Math.max(endY, 0) + 0.36, targetZ);
        fwdRingTop.visible = true;

        fwdRingBottom.position.set(targetX, Math.min(endY, 0) - 0.36, targetZ);
        fwdRingBottom.visible = true;

        const aheadInfo: AheadSummary = {
          aheadGexUsd: aheadAvgGex,
          aheadTargetPrice,
          direction,
          label: aheadAvgGex >= 0 ? '+GEX Resistance / Pinning Ahead' : '-GEX Acceleration Pocket Ahead',
        };
        sceneRefs.current.aheadInfo = aheadInfo;
        setAheadSummary(aheadInfo);

        sceneRefs.current.spotSurfaceGexUsd = spotAggregateRawGex;
        sceneRefs.current.spotAnchor3D.set(spotX, (isNegSpotRegime ? spotYBot - 0.75 : spotYTop + 0.95), spotZ);
        sceneRefs.current.spotAnchorVisible = true;
      } else {
        forwardDotsTop.count = 0;
        forwardDotsTop.visible = false;
        forwardDotsBottom.count = 0;
        forwardDotsBottom.visible = false;
        fwdDashedTop.visible = false;
        fwdDashedBottom.visible = false;
        fwdRingTop.visible = false;
        fwdRingBottom.visible = false;
        spotBeaconPin.visible = false;
        spotSphereMesh.visible = false;
        spotRingMesh.visible = false;
        spotHitProxy.visible = false;
        spotPlane.visible = false;
        spotRidgeLine.visible = false;
        sceneRefs.current.spotAnchorVisible = false;
      }

      if (cw !== null && cw >= minStrike && cw <= maxStrike) {
        callWallLine.position.x = mapStrikeToX(cw);
        callWallLine.visible = true;
      } else {
        callWallLine.visible = false;
      }

      if (pw !== null && pw >= minStrike && pw <= maxStrike) {
        putWallLine.position.x = mapStrikeToX(pw);
        putWallLine.visible = true;
      } else {
        putWallLine.visible = false;
      }

      if (gf !== null && gf >= minStrike && gf <= maxStrike) {
        flipLine.position.x = mapStrikeToX(gf);
        flipLine.visible = true;
      } else {
        flipLine.visible = false;
      }

      // Rebuild calibrated 3D X (Strikes), Z (Expirations/DTE), and Y ($M GEX) axis labels
      clearAxisLabels();
      const hwAxis = X_WIDTH * 0.5;
      const hdAxis = Z_DEPTH * 0.5;

      // X-axis Strike ticks along front rail
      for (let i = 0; i <= 4; i++) {
        const u = i / 4;
        const px = -hwAxis + u * X_WIDTH;
        const strikeVal = minStrike + u * strikeSpan;
        const sp = createAxisLabelSprite(fmtCompactStrike(strikeVal), '#cbd5e1', 2.4, 0.62);
        sp.position.set(px, -0.32, hdAxis + 0.85);
        axisLabelsGroup.add(sp);
      }
      const xTitle = createAxisLabelSprite('STRIKE PRICE', '#64748b', 3.0, 0.62);
      xTitle.position.set(0, -0.58, hdAxis + 1.65);
      axisLabelsGroup.add(xTitle);

      // Z-axis Expiration/DTE ticks along right rail
      const expSamples = exps.length <= 5 ? exps : [0, 0.25, 0.5, 0.75, 1].map((f) => exps[Math.min(exps.length - 1, Math.round(f * (exps.length - 1)))]);
      const uniqueExpSamples = [...new Set(expSamples)];
      const nowAxisMs = Date.now();
      for (const expStr of uniqueExpSamples) {
        const expIdx = exps.indexOf(expStr);
        const nz = exps.length <= 1 ? 0.5 : expIdx / (exps.length - 1);
        const pz = (nz - 0.5) * Z_DEPTH;
        const dte = Math.max(0, Math.round((Date.parse(`${expStr}T20:00:00Z`) - nowAxisMs) / 86_400_000));
        const sp = createAxisLabelSprite(`${dte}d · ${expStr.slice(5)}`, '#cbd5e1', 2.9, 0.6);
        sp.position.set(hwAxis + 1.55, -0.25, pz);
        axisLabelsGroup.add(sp);
      }

      // Y-axis $M GEX scale along back-left vertical mast
      const peakScaleM = symScale / 1_000_000;
      const yMaxPos = Math.max(terrainMaxY, 1.5);
      const yMinNeg = Math.min(terrainMinY, -1.5);
      const yLabels: Array<{ y: number; txt: string; col: string }> = [
        { y: yMaxPos, txt: `+${peakScaleM >= 10 ? peakScaleM.toFixed(0) : peakScaleM.toFixed(1)}M`, col: '#34d399' },
        { y: 0, txt: '0 GEX', col: '#94a3b8' },
        { y: yMinNeg, txt: `-${peakScaleM >= 10 ? peakScaleM.toFixed(0) : peakScaleM.toFixed(1)}M`, col: '#fb7185' },
      ];
      for (const item of yLabels) {
        const sp = createAxisLabelSprite(item.txt, item.col, 2.5, 0.62);
        sp.position.set(-hwAxis - 1.35, item.y, -hdAxis);
        axisLabelsGroup.add(sp);
      }
    };

    const updateProjectedSpotBadge = () => {
      const badge = spotTagRef.current;
      if (!badge) return;
      if (!sceneRefs.current.spotAnchorVisible || dataRef.current.nqSpot <= 0) {
        badge.style.opacity = '0';
        return;
      }
      _projVec.copy(sceneRefs.current.spotAnchor3D).project(camera);
      if (_projVec.z > 1) {
        badge.style.opacity = '0';
        return;
      }
      const w = renderer.domElement.clientWidth;
      const h = renderer.domElement.clientHeight;
      const sx = (_projVec.x * 0.5 + 0.5) * w;
      const sy = (-_projVec.y * 0.5 + 0.5) * h;
      badge.style.opacity = '1';
      badge.style.transform = `translate3d(${Math.round(sx)}px, ${Math.round(sy)}px, 0) translate(-50%, -100%)`;
    };

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || typeof gl.fenceSync !== 'function') {
        rafId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          rafId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          rafId = window.setTimeout(cb, 80);
        }
      };
      rafId = window.setTimeout(poll, 5);
    }

    const requestRender = () => {
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      rafId = requestAnimationFrame((now) => {
        renderDirty = false;
        const dt = Math.min((now - lastTime) / 1000, 0.05);
        lastTime = now;

        let keepAnimating = false;
        if (sceneRefs.current.animatingCam) {
          const lambda = 10;
          camera.position.x = THREE.MathUtils.damp(camera.position.x, sceneRefs.current.camTargetPos.x, lambda, dt);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, sceneRefs.current.camTargetPos.y, lambda, dt);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, sceneRefs.current.camTargetPos.z, lambda, dt);
          controls.target.x = THREE.MathUtils.damp(controls.target.x, sceneRefs.current.camTargetLook.x, lambda, dt);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, sceneRefs.current.camTargetLook.y, lambda, dt);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, sceneRefs.current.camTargetLook.z, lambda, dt);

          if (camera.position.distanceTo(sceneRefs.current.camTargetPos) < 0.04) {
            camera.position.copy(sceneRefs.current.camTargetPos);
            controls.target.copy(sceneRefs.current.camTargetLook);
            sceneRefs.current.animatingCam = false;
          } else {
            keepAnimating = true;
          }
        }

        const targetSpotScale = sceneRefs.current.spotHovered ? 1.24 : 1.0;
        if (Math.abs(spotSphereMesh.scale.x - targetSpotScale) > 0.005) {
          const nextS = THREE.MathUtils.damp(spotSphereMesh.scale.x, targetSpotScale, 14, dt);
          spotSphereMesh.scale.setScalar(nextS);
          spotRingMesh.scale.setScalar(nextS);
          keepAnimating = true;
        }

        if (controls.update()) {
          keepAnimating = true;
        }

        renderer.render(scene, camera);
        updateProjectedSpotBadge();

        const done = () => {
          renderBusy = false;
          if (renderDirty || keepAnimating) {
            requestRender();
          }
        };

        if (isSoftwareGl) afterDraw(done);
        else done();
      });
    };

    const stopCamTransition = () => {
      sceneRefs.current.animatingCam = false;
    };

    sceneRefs.current.renderer = renderer;
    sceneRefs.current.scene = scene;
    sceneRefs.current.camera = camera;
    sceneRefs.current.controls = controls;
    sceneRefs.current.surfaceMesh = surfaceMesh;
    sceneRefs.current.wireMesh = wireMesh;
    sceneRefs.current.trailLineTop = trailLineTop;
    sceneRefs.current.trailLineBottom = trailLineBottom;
    sceneRefs.current.trailTubeTop = trailTubeTop;
    sceneRefs.current.trailTubeBottom = trailTubeBottom;
    sceneRefs.current.forwardDotsTop = forwardDotsTop;
    sceneRefs.current.forwardDotsBottom = forwardDotsBottom;
    sceneRefs.current.fwdDashedTop = fwdDashedTop;
    sceneRefs.current.fwdDashedBottom = fwdDashedBottom;
    sceneRefs.current.fwdRingTop = fwdRingTop;
    sceneRefs.current.fwdRingBottom = fwdRingBottom;
    sceneRefs.current.spotBeaconPin = spotBeaconPin;
    sceneRefs.current.spotSphereMesh = spotSphereMesh;
    sceneRefs.current.spotRingMesh = spotRingMesh;
    sceneRefs.current.spotHitProxy = spotHitProxy;
    sceneRefs.current.spotPlane = spotPlane;
    sceneRefs.current.spotRidgeLine = spotRidgeLine;
    sceneRefs.current.callWallLine = callWallLine;
    sceneRefs.current.putWallLine = putWallLine;
    sceneRefs.current.flipLine = flipLine;
    sceneRefs.current.requestRender = requestRender;
    sceneRefs.current.updateSurfaceFromData = updateSurfaceFromData;

    controls.addEventListener('change', requestRender);
    controls.addEventListener('start', stopCamTransition);

    let lastPick = 0;
    const handlePointerMove = (ev: PointerEvent) => {
      const now = performance.now();
      if (now - lastPick < 35) return;
      lastPick = now;

      const rect = renderer.domElement.getBoundingClientRect();
      _pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      _pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;

      _raycaster.setFromCamera(_pointer, camera);

      if (spotHitProxy.visible) {
        const spotHits = _raycaster.intersectObject(spotHitProxy, false);
        if (spotHits.length > 0) {
          const { nqSpot: curSpot, netGex: aggGex } = dataRef.current;
          const ahead = sceneRefs.current.aheadInfo;
          const prevHovered = sceneRefs.current.spotHovered;
          sceneRefs.current.spotHovered = true;
          renderer.domElement.style.cursor = 'pointer';
          setHoveredPoint(null);
          setHoveredSpot({
            price: curSpot,
            surfaceGexUsd: sceneRefs.current.spotSurfaceGexUsd,
            aggregateNetGexUsd: aggGex,
            aheadGexUsd: ahead.aheadGexUsd,
            aheadTargetPrice: ahead.aheadTargetPrice,
            aheadLabel: ahead.label,
          });
          if (!prevHovered) requestRender();
          return;
        }
      }

      if (sceneRefs.current.spotHovered) {
        sceneRefs.current.spotHovered = false;
        renderer.domElement.style.cursor = '';
        setHoveredSpot(null);
        requestRender();
      } else {
        setHoveredSpot(null);
      }

      const hits = _raycaster.intersectObject(surfaceMesh, false);
      if (hits.length > 0 && sceneRefs.current.activePoints.length > 0) {
        const hit = hits[0].point;
        const { minStrike, maxStrike, exps, activePoints } = sceneRefs.current;
        const strikeApprox = minStrike + (hit.x / X_WIDTH + 0.5) * (maxStrike - minStrike);
        const expIdxApprox =
          exps.length <= 1 ? 0 : Math.round((hit.z / Z_DEPTH + 0.5) * (exps.length - 1));
        const targetExp = exps[Math.min(Math.max(expIdxApprox, 0), exps.length - 1)];

        let best: GexSurfacePoint | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const pt of activePoints) {
          const expPenalty = pt.expiration === targetExp ? 0 : 1000;
          const d = Math.abs(pt.nq_strike - strikeApprox) + expPenalty;
          if (d < bestDist) {
            bestDist = d;
            best = pt;
          }
        }
        setHoveredPoint(best);
      } else {
        setHoveredPoint(null);
      }
    };

    const handlePointerLeave = () => {
      if (sceneRefs.current.spotHovered) {
        sceneRefs.current.spotHovered = false;
        renderer.domElement.style.cursor = '';
        requestRender();
      }
      setHoveredSpot(null);
      setHoveredPoint(null);
    };

    renderer.domElement.addEventListener('pointermove', handlePointerMove);
    renderer.domElement.addEventListener('pointerleave', handlePointerLeave);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(entry.contentRect.width, 320);
        const h = Math.max(entry.contentRect.height, 380);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        requestRender();
      }
    });
    resizeObserver.observe(container);

    updateSurfaceFromData();
    requestRender();

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointermove', handlePointerMove);
      renderer.domElement.removeEventListener('pointerleave', handlePointerLeave);
      controls.removeEventListener('change', requestRender);
      controls.removeEventListener('start', stopCamTransition);
      controls.dispose();
      surfaceGeo.dispose();
      surfaceMat.dispose();
      wireMat.dispose();
      trailLineTop.geometry.dispose();
      trailLineBottom.geometry.dispose();
      trailTubeTop.geometry.dispose();
      trailTubeBottom.geometry.dispose();
      trailMatSolid.dispose();
      trailTubeMat.dispose();
      fwdDotGeo.dispose();
      fwdDotMat.dispose();
      fwdDashedTop.geometry.dispose();
      fwdDashedBottom.geometry.dispose();
      fwdDashedMat.dispose();
      fwdRingGeo.dispose();
      fwdRingMat.dispose();
      spotBeaconGeo.dispose();
      spotBeaconMat.dispose();
      spotSphereGeo.dispose();
      spotSphereMat.dispose();
      spotRingGeo.dispose();
      spotRingMat.dispose();
      spotHitGeo.dispose();
      spotHitMat.dispose();
      zeroPlaneGeo.dispose();
      zeroPlaneMat.dispose();
      spotGeo.dispose();
      spotMat.dispose();
      spotLineGeo.dispose();
      spotLineMat.dispose();
      for (const g of wallGeos) g.dispose();
      for (const m of wallMats) m.dispose();
      clearAxisLabels();
      frameGeo.dispose();
      frameMat.dispose();
      pmrem.dispose();
      renderer.dispose();
    };
  }, []);

  useEffect(() => {
    sceneRefs.current.updateSurfaceFromData();
    sceneRefs.current.requestRender();
  }, [effectiveSurface, nqSpot, callWallNq, putWallNq, gammaFlipNq, heightBoost, sharpness, effectiveTrail, netGex]);

  const applyPreset = (next: CameraPreset) => {
    setPreset(next);
    const refs = sceneRefs.current;
    if (next === 'isometric') {
      refs.camTargetPos.set(16.0, 8.2, 21.0);
      refs.camTargetLook.set(0, -0.35, 0);
    } else if (next === 'top') {
      refs.camTargetPos.set(0, 26, 2.2);
      refs.camTargetLook.set(0, 0, 0);
    } else {
      refs.camTargetPos.set(0, 0.4, 24.5);
      refs.camTargetLook.set(0, 0, 0);
    }
    refs.animatingCam = true;
    refs.requestRender();
  };

  if (webglError) {
    return (
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-6 bg-white dark:bg-slate-900/60 text-xs text-slate-600 dark:text-slate-300">
        3D Heatmap unavailable in this browser context ({webglError}). Use the 2D GEX map below.
      </div>
    );
  }

  return (
    <div className="dc-panel overflow-hidden">
      <div className="px-5 py-3.5 border-b border-[var(--dc-border)] bg-slate-100/80 dark:bg-[#10141c] flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              3D Gamma Exposure Terrain ({symbolLabel} · Dollar GEX / $1 Move)
            </h3>
            {feedModeBadge && (
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold border whitespace-nowrap ${
                  feedModeBadge.includes('STATIC')
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                }`}
              >
                {feedModeBadge}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
            {surfaceStats.exps.length} Expirations · {surfaceStats.strikes.length} Strikes ·{' '}
            {feedReason ? feedReason : 'Solid Purple = Path From History · Dotted = Projected Path Ahead'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
          {netGex !== null && Number.isFinite(netGex) && (
            <span className={netGex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
              Net GEX {fmtUsdMillions(netGex)} ({netGex >= 0 ? '+GEX' : '-GEX'})
            </span>
          )}
          <span className="text-emerald-400">+GEX Peaks</span>
          <span className="text-rose-400">-GEX Valleys</span>
          {netDex !== null && Number.isFinite(netDex) && (
            <span className={netDex >= 0 ? 'text-sky-300 font-semibold' : 'text-amber-300 font-semibold'}>
              DEX {fmtUsdMillions(netDex)}
            </span>
          )}
          {vixSpot !== null && vixSpot > 0 && (
            <span className="text-amber-400 font-semibold">VIX {vixSpot.toFixed(2)}</span>
          )}
          {aheadSummary && (
            <span className={aheadSummary.aheadGexUsd >= 0 ? 'text-emerald-300 font-semibold' : 'text-rose-300 font-semibold'}>
              Ahead ({aheadSummary.direction}): {fmtUsdMillions(aheadSummary.aheadGexUsd)}
            </span>
          )}

          <div className="flex items-center gap-1 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
            <span className="px-1.5 text-[10px] text-slate-400">Path</span>
            {(
              [
                { id: 'live', label: 'Live' },
                { id: '1m', label: '1m' },
                { id: '5m', label: '5m' },
                { id: '15m', label: '15m' },
                { id: '1h', label: '1H' },
                { id: '4h', label: '4H' },
                { id: '1d', label: '1D' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTrailTf(opt.id)}
                className={`px-1.5 py-0.5 rounded text-[11px] transition-colors whitespace-nowrap ${
                  trailTf === opt.id ? 'bg-purple-600 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
            <span className="px-1.5 text-[10px] text-slate-400">DTE</span>
            {(
              [
                { id: 'all', label: 'All' },
                { id: '2', label: '≤2D' },
                { id: '7', label: '≤7D' },
                { id: '30', label: '≤30D' },
                { id: '90', label: '≤90D' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setDteHorizon(opt.id)}
                className={`px-1.5 py-0.5 rounded text-[11px] transition-colors whitespace-nowrap ${
                  dteHorizon === opt.id ? 'bg-sky-600 text-white font-semibold' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="relative h-[500px] w-full select-none">
        <div ref={containerRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

        {/* Projected 3D Current Price marker anchored to the Live Spot sphere */}
        <div
          ref={spotTagRef}
          className={`absolute top-0 left-0 pointer-events-none bg-[#0b0e14]/95 text-[11px] font-mono font-bold px-2 py-0.5 rounded border transition-opacity duration-150 tabular-nums ${
            (netGex ?? 0) < 0
              ? 'text-rose-200 border-rose-500/80'
              : 'text-emerald-200 border-emerald-500/80'
          }`}
          style={{ opacity: 0 }}
        >
          SPOT {nqSpot > 0 ? nqSpot.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'}
          {netGex !== null && Number.isFinite(netGex) ? ` · ${netGex >= 0 ? '+GEX' : '-GEX'}` : ''}
        </div>

        {/* Dedicated HUD Inspection Readout */}
        <div className="absolute top-3 left-3 pointer-events-none bg-[#0a0d14]/92 border border-[#1e2736] rounded px-3.5 py-2.5 text-xs font-mono tabular-nums text-slate-200 max-w-md">
          {hoveredSpot ? (
            <div className="space-y-1">
              <div className={(hoveredSpot.aggregateNetGexUsd ?? hoveredSpot.surfaceGexUsd) >= 0 ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                LIVE SPOT · {symbolLabel} {hoveredSpot.price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className={(hoveredSpot.aggregateNetGexUsd ?? hoveredSpot.surfaceGexUsd) >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                Net GEX / $1: {hoveredSpot.aggregateNetGexUsd !== null ? fmtUsdMillions(hoveredSpot.aggregateNetGexUsd) : '—'}
                {' · '}Spot Col: {fmtUsdMillions(hoveredSpot.surfaceGexUsd)}
              </div>
              <div className={hoveredSpot.aheadGexUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                In Front ({hoveredSpot.aheadTargetPrice.toFixed(1)}): {fmtUsdMillions(hoveredSpot.aheadGexUsd)} ({hoveredSpot.aheadLabel})
              </div>
              <div className="text-slate-400 text-[11px]">
                {callWallNq ? `Call Wall ${callWallNq.toFixed(1)} (${(callWallNq - hoveredSpot.price >= 0 ? '+' : '') + (callWallNq - hoveredSpot.price).toFixed(1)})` : ''}
                {gammaFlipNq ? ` · Flip ${gammaFlipNq.toFixed(1)}` : ''}
                {putWallNq ? ` · Put Wall ${putWallNq.toFixed(1)}` : ''}
              </div>
            </div>
          ) : hoveredPoint ? (
            <div className="space-y-0.5">
              <div className="text-sky-400 font-semibold">
                {symbolLabel} {hoveredPoint.nq_strike.toLocaleString(undefined, { maximumFractionDigits: 2 })} ({hoveredPoint.strike}) · {hoveredPoint.expiration} ({hoveredPoint.dte_days}d)
              </div>
              <div className={hoveredPoint.net_gex >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                Net GEX / $1: {fmtUsdMillions(hoveredPoint.net_gex)}
              </div>
              <div className="text-slate-400">
                Call OI {hoveredPoint.call_oi.toLocaleString()} · Put OI {hoveredPoint.put_oi.toLocaleString()} · IV{' '}
                {(hoveredPoint.iv * 100).toFixed(1)}%
              </div>
            </div>
          ) : (
            <div className="space-y-0.5">
              {netGex !== null && Number.isFinite(netGex) && (
                <div className={netGex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  Active Regime: {netGex >= 0 ? '+GEX Positive' : '-GEX Negative'} ({fmtUsdMillions(netGex)})
                </div>
              )}
              {aheadSummary ? (
                <div className={aheadSummary.aheadGexUsd >= 0 ? 'text-emerald-300/90' : 'text-rose-300/90'}>
                  {aheadSummary.label} ({fmtUsdMillions(aheadSummary.aheadGexUsd)})
                </div>
              ) : null}
              <div className="text-slate-400 text-[11px]">
                Hover spot beacon for Live GEX · Drag to orbit · Scroll to zoom
              </div>
            </div>
          )}
        </div>

        {/* Single collapsible bottom dock */}
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-[#0a0d14]/95 border border-[#1e2736] rounded px-3 py-2 flex flex-wrap items-center gap-3 text-xs">
          {!controlsCollapsed && (
            <>
              <div className="flex items-center gap-1 bg-slate-900 rounded p-0.5">
                {(
                  [
                    { id: 'isometric', label: 'Split +/-' },
                    { id: 'side', label: 'Side Profile' },
                    { id: 'top', label: 'Top Heatmap' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => applyPreset(item.id)}
                    className={`px-2.5 py-1 rounded font-medium transition-colors whitespace-nowrap ${
                      preset === item.id ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <label className="flex items-center gap-2 text-slate-300 font-mono">
                <span>Height</span>
                <input
                  type="range"
                  min={0.6}
                  max={2.6}
                  step={0.1}
                  value={heightBoost}
                  onChange={(e) => setHeightBoost(Number(e.target.value))}
                  className="w-16 accent-purple-500"
                />
              </label>

              <label className="flex items-center gap-2 text-slate-300 font-mono">
                <span>Sharpness</span>
                <input
                  type="range"
                  min={0.8}
                  max={2.8}
                  step={0.1}
                  value={sharpness}
                  onChange={(e) => setSharpness(Number(e.target.value))}
                  className="w-16 accent-sky-500"
                />
              </label>
            </>
          )}

          <button
            type="button"
            onClick={() => setControlsCollapsed((c) => !c)}
            className="px-2 py-1 text-slate-300 hover:text-white font-medium whitespace-nowrap"
          >
            {controlsCollapsed ? '▴ Show Controls' : '▾ Hide Controls'}
          </button>
        </div>
      </div>
    </div>
  );
}
