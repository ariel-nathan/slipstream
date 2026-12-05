// Gradient sky dome with a sun disc and flat toon clouds, all in one cheap
// shader. Drawn last among opaques so hidden pixels are depth-rejected.
import {
	dot,
	Fn,
	max,
	mix,
	mrt,
	mx_fractal_noise_float,
	normalize,
	positionLocal,
	pow,
	smoothstep,
	time,
	uniform,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import type { Look } from "./looks.ts";

export interface Sky {
	mesh: THREE.Mesh;
	sunDir: THREE.Vector3;
	horizon: THREE.Color;
	setColors(zenith: THREE.Color, horizon: THREE.Color): void;
	/** Sun glow and clouds for an environment. */
	setLook(sky: Look["sky"]): void;
	follow(camera: THREE.Camera): void;
	dispose(): void;
}

export const SKY_RADIUS = 1600;

export function createSky(sunDir: THREE.Vector3): Sky {
	const uSun = uniform(sunDir.clone().normalize());
	const uZenith = uniform(new THREE.Color(0x3d8eea));
	const uHorizon = uniform(new THREE.Color(0xcfe9ff));
	const uWarm = uniform(new THREE.Color(1.0, 0.85, 0.6));
	const uGlow = uniform(0.22);
	const uCloud = uniform(new THREE.Color(0.78, 0.84, 0.97));
	const uCloudShade = uniform(new THREE.Color(1.0, 0.99, 0.97));
	const uCover = uniform(0.2);

	const dirNode = normalize(positionLocal);
	const sunDisc = Fn(() => {
		const sd = dot(dirNode, uSun);
		return smoothstep(0.99955, 0.9997, sd);
	})();

	const colorNode = Fn(() => {
		const d = dirNode;
		const y = d.y;
		const t = pow(smoothstep(-0.03, 0.55, y), 0.8);
		const sd = max(dot(d, uSun), 0);
		const base = mix(uHorizon, uZenith, t).toVar();
		base.addAssign(uWarm.mul(pow(sd, 6).mul(uGlow)));
		// Flat clouds on a virtual plane above the camera.
		const py = max(y, 0.04);
		const p = d.xz
			.div(py)
			.mul(0.55)
			.add(vec2(time.mul(0.006), time.mul(0.002)));
		const n = mx_fractal_noise_float(vec3(p.x, p.y, 0.0), 3, 2.0, 0.5, 1.0);
		const sunOff = uSun.xz.mul(0.18);
		const n2 = mx_fractal_noise_float(
			vec3(p.x.add(sunOff.x), p.y.add(sunOff.y), 0.0),
			3,
			2.0,
			0.5,
			1.0,
		);
		const fade = smoothstep(0.03, 0.2, y);
		const cover = smoothstep(uCover, uCover.add(0.03), n).mul(fade);
		const shade = smoothstep(uCover.add(0.12), uCover.add(0.16), n2);
		const cloud = mix(uCloud, uCloudShade, shade);
		const withCloud = mix(base, cloud, cover.mul(0.95));
		const disc = sunDisc.mul(1 - 0.0).mul(vec3(14, 12, 9));
		return withCloud.add(disc.mul(cover.oneMinus()));
	})();

	const mat = new THREE.MeshBasicNodeMaterial({
		side: THREE.BackSide,
		depthWrite: false,
		fog: false,
	});
	mat.name = "sky";
	mat.colorNode = vec4(colorNode, 1);
	mat.mrtNode = mrt({
		emissive: vec4(sunDisc.mul(vec3(3, 2.6, 2)), 1),
		normal: vec4(0.5, 0.5, 1, 1),
	});

	const geo = new THREE.SphereGeometry(SKY_RADIUS, 48, 24);
	const mesh = new THREE.Mesh(geo, mat);
	mesh.name = "sky";
	mesh.frustumCulled = false;
	mesh.renderOrder = 1000;
	mesh.castShadow = false;
	mesh.receiveShadow = false;

	return {
		mesh,
		sunDir: uSun.value,
		horizon: uHorizon.value,
		setColors(zenith, horizon) {
			uZenith.value.copy(zenith);
			uHorizon.value.copy(horizon);
		},
		setLook(s) {
			uWarm.value.setHex(s.glow);
			uGlow.value = s.glowStrength;
			uCloud.value.setHex(s.cloud);
			uCloudShade.value.setHex(s.cloudShade);
			uCover.value = s.cloudCover;
		},
		follow(camera) {
			mesh.position.copy(camera.position);
		},
		dispose() {
			geo.dispose();
			mat.dispose();
		},
	};
}
