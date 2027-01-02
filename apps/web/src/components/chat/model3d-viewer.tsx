import { useEffect, useRef } from "react";
import {
  Box3, Color, type Material, type Mesh, type Object3D, PerspectiveCamera, PMREMGenerator, Scene, type Texture, TextureLoader, Vector3, WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

export type Model3DViewerProps = {
  data: ArrayBuffer; alt: string; autoRotate: boolean; cameraControls: boolean; background?: string | undefined;
  height: number; onError: () => void;
};

function disposeObject(root: Object3D) {
  root.traverse((node) => {
    const mesh = node as Partial<Mesh>;
    mesh.geometry?.dispose();
    const materials = mesh.material === undefined ? [] : Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials as Material[]) {
      for (const value of Object.values(material)) if ((value as Partial<Texture> | null)?.isTexture) (value as Texture).dispose();
      material.dispose();
    }
  });
}

/** Renders one binary glTF model with three.js. Loaded on demand so the chat bundle stays small. */
export default function Model3DViewer({ data, alt, autoRotate, cameraControls, background, height, onError }: Model3DViewerProps) {
  const host = useRef<HTMLDivElement>(null);
  const failed = useRef(onError);
  failed.current = onError;

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ antialias: true, alpha: background === undefined });
    } catch {
      failed.current();
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    element.append(renderer.domElement);
    const scene = new Scene();
    if (background) scene.background = new Color(background);
    const environment = new PMREMGenerator(renderer);
    scene.environment = environment.fromScene(new RoomEnvironment(), 0.04).texture;
    const camera = new PerspectiveCamera(45, 1, 0.01, 1000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enabled = cameraControls;
    controls.enableDamping = true;
    controls.autoRotate = autoRotate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let model: Object3D | undefined;
    let disposed = false;

    const resize = () => {
      const width = Math.max(1, element.clientWidth);
      renderer.setSize(width, height, false);
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = `${height}px`;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();

    const loader = new GLTFLoader();
    // ImageBitmapLoader requests blob: URLs over connect-src, which the app CSP blocks; <img> loading of blob: URLs is allowed.
    loader.register((parser) => {
      parser.textureLoader = new TextureLoader(parser.options.manager);
      return { name: "ownbot_image_textures" };
    });
    loader.parse(data, "", (gltf) => {
      if (disposed) return disposeObject(gltf.scene);
      model = gltf.scene;
      const box = new Box3().setFromObject(model);
      const size = box.getSize(new Vector3()).length() || 1;
      const center = box.getCenter(new Vector3());
      model.position.sub(center);
      scene.add(model);
      camera.near = size / 100;
      camera.far = size * 100;
      camera.position.set(size * 0.6, size * 0.4, size * 0.9);
      camera.updateProjectionMatrix();
      controls.target.set(0, 0, 0);
      controls.update();
      renderer.setAnimationLoop(() => {
        controls.update();
        renderer.render(scene, camera);
      });
    }, () => {
      if (!disposed) failed.current();
    });

    return () => {
      disposed = true;
      observer.disconnect();
      renderer.setAnimationLoop(null);
      controls.dispose();
      if (model) disposeObject(model);
      scene.environment?.dispose();
      environment.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [data, autoRotate, cameraControls, background, height]);

  return <div ref={host} role="img" aria-label={alt} className="w-full overflow-hidden rounded-md" style={{ height }} />;
}
