// Gradient sky dome with a sun disc and cel cumulus clouds, all in one cheap
// shader. Drawn last among opaques so hidden pixels are depth-rejected.
import {
	atan,
	dot,
	Fn,
	float,
	floor,
	fwidth,
	hash,
	length,
	max,
	min,
	mix,
	mod,
	mrt,
	normalize,
	positionLocal,
	pow,
	sin,
	smoothstep,
	step,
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
	/**
	 * Night amount 0..1: stars come out and the sun disc becomes a cool moon.
	 * Sky, cloud and glow colours come from the (blended) Mood via setLook /
	 * setColors (nightlook.ts).
	 */
	setNight(level: number): void;
	/**
	 * Open sky (skyway, Look.space): stars always and all round, the sky
	 * below the horizon deepening to the zenith colour, and a soft nebula band.
	 */
	setSpace(on: boolean): void;
	follow(camera: THREE.Camera): void;
	dispose(): void;
}

export const SKY_RADIUS = 1600;

/** Cloud cells around the horizon, their width (radians) and puffs per cloud. */
const CLOUDS = 13;
const CLOUD_W = (Math.PI * 2) / CLOUDS;
const PUFFS = 5;

export function createSky(sunDir: THREE.Vector3): Sky {
	const uSun = uniform(sunDir.clone().normalize());
	const uZenith = uniform(new THREE.Color(0x3d8eea));
	const uHorizon = uniform(new THREE.Color(0xcfe9ff));
	const uWarm = uniform(new THREE.Color(1.0, 0.85, 0.6));
	const uGlow = uniform(0.22);
	const uCloud = uniform(new THREE.Color(0.78, 0.84, 0.97));
	const uCloudShade = uniform(new THREE.Color(1.0, 0.99, 0.97));
	const uCover = uniform(0.2);
	const uNight = uniform(0);
	const uSpace = uniform(0);
	/** Stars and moon: night, or open sky. */
	const starry = max(uNight, uSpace);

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
		// Open sky: below the horizon deepens again (no ground line out there).
		base.assign(mix(base, uZenith, smoothstep(0, -0.45, y).mul(uSpace)));
		base.addAssign(uWarm.mul(pow(sd, 6).mul(uGlow)));
		// Cel cumulus in a band above the horizon: per azimuth cell, a cloud
		// is a union of PUFFS circles in (azimuth, elevation) with a flat
		// bottom at the cell's base. Lit caps (the circles nudged up and in)
		// are the bright tops; the rest is the blue-grey underside.
		const az = atan(d.z, d.x).add(time.mul(0.003));
		const cell = floor(az.div(CLOUD_W));
		const body = float(9).toVar();
		const cap = float(9).toVar();
		for (const o of [-1, 0, 1]) {
			const c = cell.add(o);
			const k = mod(c, CLOUDS);
			const off = step(uCover, hash(k.mul(7.13).add(1.7))).mul(9);
			const floorY = hash(k.mul(3.31).add(9.1)).mul(0.09).add(0.05);
			const size = hash(k.mul(5.77).add(4.2)).mul(0.55).add(0.65);
			// Top of the shaded underside band (one level for the whole cloud).
			const band = floorY.add(size.mul(CLOUD_W * 0.07));
			for (let i = 0; i < PUFFS; i++) {
				const h = hash(k.mul(11.3).add(i * 2.71 + 0.5));
				const t = (i / (PUFFS - 1)) * 2 - 1;
				const r = h
					.mul(0.35)
					.add(0.8)
					.mul(size)
					.mul(CLOUD_W * 0.15 * (1.25 - 0.4 * Math.abs(t)));
				const cx = c
					.add(0.5)
					.add(size.mul(t * 0.27))
					.mul(CLOUD_W);
				const cy = floorY.add(r.mul(h.mul(0.6).add(0.15)));
				const dx = az.sub(cx);
				const dy = y.sub(cy);
				const flat = floorY.sub(y);
				body.assign(min(body, max(length(vec2(dx, dy)).sub(r), flat).add(off)));
				// Lit cap: the puff nudged up and shrunk, and never in the flat
				// band along the bottom (the shaded underside).
				const capD = max(
					length(vec2(dx, dy.sub(r.mul(0.4)))).sub(r.mul(0.8)),
					band.sub(y),
				);
				cap.assign(min(cap, capD.add(off)));
			}
		}
		const aa = fwidth(body).max(0.0005);
		const inside = smoothstep(aa, aa.negate(), body);
		const lit = smoothstep(aa, aa.negate(), cap);
		// A thin darker rim gives the clouds the same inked edge as the world.
		const rim = smoothstep(aa.mul(-2.5), aa.mul(-1), body).mul(inside);
		const cloud = mix(uCloudShade, uCloud, lit)
			.mul(rim.mul(-0.12).add(1))
			.toVar();
		const cover = inside.mul(smoothstep(0.0, 0.03, y));
		const withCloud = mix(base, cloud, cover);
		// Night: stars in a fixed grid of direction cells, a moon for the sun.
		const starCell = floor(d.mul(260));
		const sh = hash(
			starCell.x.mul(7.13).add(starCell.y.mul(157.7)).add(starCell.z.mul(31.9)),
		);
		const stars = smoothstep(0.9965, 0.9995, sh)
			.mul(mix(smoothstep(0.04, 0.35, y), 1, uSpace))
			.mul(cover.oneMinus())
			.mul(starry);
		const disc = sunDisc.mul(mix(vec3(14, 12, 9), vec3(2.2, 2.4, 2.9), starry));
		// Nebula: a soft band along a tilted great circle, its brightness and
		// hue drifting with azimuth; every edge is a smooth falloff.
		const across = dot(d, vec3(0.32, 0.86, 0.4).normalize());
		const along = atan(d.z, d.x);
		const swirl = sin(along.mul(3).add(y.mul(4)))
			.mul(0.5)
			.add(0.5);
		const glowBand = smoothstep(0.42, 0, across.abs())
			.mul(swirl.mul(0.7).add(0.3))
			.mul(uSpace);
		const nebula = mix(vec3(0.5, 0.08, 0.55), vec3(0.06, 0.32, 0.6), swirl).mul(
			glowBand.mul(glowBand).mul(0.5),
		);
		return withCloud
			.add(nebula)
			.add(disc.mul(cover.oneMinus()))
			.add(vec3(1.4, 1.5, 1.9).mul(stars));
	})();

	const mat = new THREE.MeshBasicNodeMaterial({
		side: THREE.BackSide,
		depthWrite: false,
		fog: false,
	});
	mat.name = "sky";
	mat.colorNode = vec4(colorNode, 1);
	mat.mrtNode = mrt({
		emissive: vec4(
			sunDisc.mul(mix(vec3(3, 2.6, 2), vec3(1.2, 1.3, 1.6), starry)),
			1,
		),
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
		setNight(level) {
			uNight.value = Math.max(0, Math.min(1, level));
		},
		setSpace(on) {
			uSpace.value = on ? 1 : 0;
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
