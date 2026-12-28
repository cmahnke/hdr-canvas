import * as THREE from "three/src/Three.js";
import WebGPURenderer from "three/src/renderers/webgpu/WebGPURenderer.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { checkDynamicRangeHigh, checkHDRCanvas, checkWebGPUHDRCanvas } from "~/hdr-canvas/hdr-check";
import { createUltraHDRTextureApplier, type UltraHDRTextureApplier } from "./ultrahdr-texture.js";

let scene: THREE.Scene,
  renderer: WebGPURenderer | THREE.WebGLRenderer,
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  model: THREE.Object3D;

let textureApplier: UltraHDRTextureApplier | undefined;
let boostTimer: ReturnType<typeof setTimeout> | undefined;

/** Encoded maximum content boost of the model texture (see metadata.cfg probe). */
const ENCODED_MAX_BOOST = 4.92611;
const BOOST_DEBOUNCE_MS = 200;

export function initModel(
  canvas: HTMLCanvasElement,
  modelUrl: string,
  boostSlider?: HTMLInputElement | null,
  boostValue?: HTMLElement | null,
  boostHint?: HTMLElement | null
) {
  if (canvas === null || canvas === undefined) {
    console.log("Model canvas is null!");
    return;
  }

  const currentWeight = (): number => {
    const value = boostSlider ? Number.parseFloat(boostSlider.value) : 1;
    return Number.isFinite(value) ? Math.max(0, value) : 1;
  };
  const renderBoostLabel = (): void => {
    if (boostValue) {
      const weight = currentWeight();
      boostValue.textContent = `${weight.toFixed(2)}× (max ${Math.pow(ENCODED_MAX_BOOST, weight).toFixed(2)}×)`;
    }
  };
  const scheduleBoostUpdate = (): void => {
    if (boostTimer !== undefined) {
      clearTimeout(boostTimer);
    }
    boostTimer = setTimeout(() => {
      boostTimer = undefined;
      textureApplier
        ?.update({ weight: currentWeight() })
        .catch((error) => console.error("Failed to apply boost to UltraHDR textures", error));
    }, BOOST_DEBOUNCE_MS);
  };
  // True HDR requires the WebGPU canvas to actually accept rgba16float with
  // extended tone mapping (Safari ignores the format, WebKit bug 333331) on an
  // HDR-capable display/canvas. Without it the HDR texture would render
  // clipped through an SDR output, so the original SDR texture is kept.
  const hdrCapablePromise = (async (): Promise<boolean> =>
    (await checkWebGPUHDRCanvas()) && (checkHDRCanvas() || checkDynamicRangeHigh()))();

  renderBoostLabel();
  boostSlider?.addEventListener("input", () => {
    renderBoostLabel();
    scheduleBoostUpdate();
  });

  const loader = new GLTFLoader();
  scene = new THREE.Scene();

  loader.load(
    modelUrl,
    function (gltf) {
      model = gltf.scene;
      // Note: Don't use `instanceof` on the model here! The Vite dependency
      // optimization resolves `three/examples/jsm/...` imports (which use bare
      // `three` imports) to a different copy of the three classes than
      // `three/src/...` imports used here, so `instanceof` checks would fail.
      model.traverse((element) => {
        const object = element as THREE.Mesh;
        if (!object.isMesh || !object.material) {
          return;
        }
        const convert = (source: THREE.Material) => {
          const targetMaterial = new THREE.MeshBasicMaterial();
          // Basic materials are used for testing, no tone mapping is applied
          THREE.MeshBasicMaterial.prototype.copy.call(targetMaterial, source);
          return targetMaterial;
        };
        if (Array.isArray(object.material)) {
          object.material = object.material.map(convert);
        } else {
          object.material = convert(object.material);
        }
      });
      model.position.y = -1.0;
      scene.add(model);
      // The GLB texture is an UltraHDR JPEG: browsers don't apply gain maps on
      // texture uploads, so the gain map is applied in JavaScript and the
      // result replaces the tone mapped SDR base texture. Model and renderers
      // stay usable while the replacement decodes. The boost slider re-applies
      // the gain map with a slider-driven weight (debounced re-decode).
      void (async () => {
        if (!(await hdrCapablePromise)) {
          // No HDR output path: keep the loader's SDR texture untouched.
          return;
        }
        textureApplier = await createUltraHDRTextureApplier(gltf, new URL(modelUrl, window.location.href));
        const appliedWeight = currentWeight();
        await textureApplier.update({ weight: appliedWeight });
        // The slider may have moved while the first decode was running.
        if (currentWeight() !== appliedWeight) {
          scheduleBoostUpdate();
        }
      })().catch((error) => {
        console.error("Failed to apply UltraHDR textures", error);
      });
    },
    function (xhr) {
      console.log((xhr.loaded / xhr.total) * 100 + "% loaded");
    },
    function (error) {
      console.log("An error happened", error);
    }
  );

  void (async () => {
    const hdrCapable = await hdrCapablePromise;
    if (hdrCapable) {
      // Stock three delivers an HDR canvas (float16 + extended tone mapping) via `outputType`.
      // No tone mapping: HDR texture values above SDR white must reach the display
      // unmodified (the WebGPU canvas is configured with extended tone mapping via
      // `outputType`, which is the display side of the canvas, not a material
      // tone mapping operator).
      renderer = new WebGPURenderer({ canvas: canvas, antialias: true, outputType: THREE.HalfFloatType });
      renderer.toneMapping = THREE.NoToneMapping;
    } else {
      renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
      if (boostSlider) {
        boostSlider.disabled = true;
      }
      if (boostHint) {
        boostHint.textContent = "HDR output unavailable in this browser — showing SDR";
      }
    }
    const parentWidth = renderer.domElement.parentElement!.clientWidth;
    const parentHeight = renderer.domElement.parentElement!.clientHeight;

    camera = new THREE.PerspectiveCamera(40, parentWidth / parentHeight, 0.25, 20);

    camera.position.set(0, 6, 10);
    camera.lookAt(0, 0, 0);

    const ratio = window.devicePixelRatio || 1;
    renderer.setPixelRatio(ratio);

    renderer.setSize(parentWidth, parentHeight);
    renderer.setAnimationLoop(animate);
    renderer.setClearColor(0x000000, 0);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.05;
    controls.minPolarAngle = 0;
    controls.maxPolarAngle = Math.PI * 0.5;
    controls.maxDistance = 18;
    controls.minDistance = 4;

    window.addEventListener("resize", () => {
      camera.aspect = canvas.parentElement!.clientWidth / canvas.parentElement!.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(canvas.parentElement!.clientWidth, canvas.parentElement!.clientHeight);
    });
  })().catch((error) => console.error("Failed to initialize renderer", error));
}

function animate() {
  setTimeout(function () {
    requestAnimationFrame(animate);
  }, 1000 / 30);

  controls.update();
  renderer.render(scene, camera);
}
