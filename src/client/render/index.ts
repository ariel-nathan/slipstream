// STUB (owned by the render agent, to be replaced): flat ribbon + boxes.
import * as THREE from "three/webgpu";
import type { KartView, Track } from "../../sim/index.ts";

export type Quality = "low" | "high";

export interface RenderOptions {
	quality: Quality;
	/** Reduce flashing/shake (accessibility). */
	calm: boolean;
}

export interface RenderFrame {
	karts: readonly KartView[];
	/** Index into `karts` the camera follows. */
	focus: number;
	/** Seconds since last render call (for camera smoothing / effects only). */
	dt: number;
}

export interface Renderer {
	render(frame: RenderFrame): void;
	/** Replace the track (new race). */
	setTrack(track: Track): void;
	setOptions(opts: Partial<RenderOptions>): void;
	resize(width: number, height: number, pixelRatio: number): void;
	dispose(): void;
}

export async function createRenderer(
	canvas: HTMLCanvasElement,
	track: Track,
	opts: RenderOptions,
): Promise<Renderer> {
	const renderer = new THREE.WebGPURenderer({ canvas, antialias: true });
	await renderer.init();
	const scene = new THREE.Scene();
	scene.background = new THREE.Color(0x9fd3ff);
	scene.add(new THREE.HemisphereLight(0xffffff, 0x445522, 2));
	const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 2000);
	let trackMesh: THREE.Mesh | null = null;

	const buildTrack = (t: Track) => {
		if (trackMesh) {
			scene.remove(trackMesh);
			trackMesh.geometry.dispose();
		}
		const pos: number[] = [];
		const idx: number[] = [];
		for (let i = 0; i < t.count; i++) {
			const px = t.position[i * 3] as number;
			const py = t.position[i * 3 + 1] as number;
			const pz = t.position[i * 3 + 2] as number;
			const hw = (t.width[i] as number) / 2;
			const rx = t.right[i * 3] as number;
			const ry = t.right[i * 3 + 1] as number;
			const rz = t.right[i * 3 + 2] as number;
			pos.push(
				px - rx * hw,
				py - ry * hw,
				pz - rz * hw,
				px + rx * hw,
				py + ry * hw,
				pz + rz * hw,
			);
			const a = i * 2;
			const b = ((i + 1) % t.count) * 2;
			idx.push(a, b, a + 1, a + 1, b, b + 1);
		}
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
		g.setIndex(idx);
		g.computeVertexNormals();
		trackMesh = new THREE.Mesh(
			g,
			new THREE.MeshStandardNodeMaterial({
				color: 0x555566,
				side: THREE.DoubleSide,
			}),
		);
		scene.add(trackMesh);
	};
	buildTrack(track);

	const ground = new THREE.Mesh(
		new THREE.PlaneGeometry(4000, 4000),
		new THREE.MeshStandardNodeMaterial({ color: 0x6fbf5a }),
	);
	ground.rotation.x = -Math.PI / 2;
	ground.position.y = -0.05;
	scene.add(ground);

	const kartGeo = new THREE.BoxGeometry(1.4, 0.8, 2.2);
	kartGeo.translate(0, 0.4, 0);
	const karts: THREE.Mesh[] = [];
	const ensureKarts = (n: number) => {
		while (karts.length < n) {
			const m = new THREE.Mesh(
				kartGeo,
				new THREE.MeshStandardNodeMaterial({
					color: new THREE.Color().setHSL(karts.length / 12, 0.8, 0.55),
				}),
			);
			karts.push(m);
			scene.add(m);
		}
	};

	const camPos = new THREE.Vector3();
	return {
		render(frame) {
			ensureKarts(frame.karts.length);
			frame.karts.forEach((k, i) => {
				const m = karts[i] as THREE.Mesh;
				m.position.set(k.x, k.y, k.z);
				m.rotation.set(0, k.yaw, 0);
			});
			const f = frame.karts[frame.focus];
			if (f) {
				const target = new THREE.Vector3(
					f.x - Math.sin(f.yaw) * 7,
					f.y + 3,
					f.z - Math.cos(f.yaw) * 7,
				);
				camPos.lerp(target, 1 - Math.exp(-frame.dt * 8));
				camera.position.copy(camPos);
				camera.lookAt(f.x, f.y + 1, f.z);
			}
			renderer.render(scene, camera);
		},
		setTrack: buildTrack,
		setOptions() {},
		resize(w, h, pr) {
			renderer.setPixelRatio(pr);
			renderer.setSize(w, h, false);
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
		},
		dispose() {
			renderer.dispose();
		},
	};
}
