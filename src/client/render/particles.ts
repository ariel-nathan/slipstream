// CPU-simulated, GPU-instanced particles (no compute, so the WebGL2 fallback
// works). Two systems, one draw call each:
//  - glow: additive camera-facing streaks in HDR (sparks, flames, air lines);
//    they also write the emissive MRT target so bloom picks them up.
//  - puffs: light, self-lit cartoon smoke/dust blobs (two flat tones, soft
//    rim) that pop out, drift up and dissolve. Alpha blended and kept out of
//    the depth / normal / emissive targets, so they never read as solid rocks
//    or pick up ink lines.
import {
	attribute,
	cameraProjectionMatrix,
	cameraViewMatrix,
	dot,
	Fn,
	length,
	mix,
	mrt,
	normalGeometry,
	normalView,
	positionGeometry,
	positionLocal,
	positionViewDirection,
	select,
	smoothstep,
	step,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";

export interface GlowSpawn {
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
	r: number;
	g: number;
	b: number;
	size: number;
	life: number;
	/** Streak length per unit velocity (seconds). 0 = round sprite. */
	stretch: number;
	gravity: number;
	drag: number;
}

export interface PuffSpawn {
	x: number;
	y: number;
	z: number;
	vx: number;
	vy: number;
	vz: number;
	r: number;
	g: number;
	b: number;
	size: number;
	life: number;
}

const GLOW_STRIDE = 16;
/** Fixed key light for the two-tone puff shading (up and a little sideways). */
const PUFF_LIGHT = vec3(0.35, 0.85, 0.4).normalize();

/** A small cartoon cloud: one big lobe and two smaller ones (unit radius). */
function cloudGeometry(): THREE.BufferGeometry {
	const lobes: [number, number, number, number, number][] = [
		// radius, x, y, z, detail
		[0.8, 0, 0, 0, 1],
		[0.55, 0.6, -0.15, 0.2, 0],
		[0.5, -0.45, 0.1, -0.4, 0],
	];
	const pos: number[] = [];
	const nrm: number[] = [];
	for (const [r, x, y, z, d] of lobes) {
		const g = new THREE.IcosahedronGeometry(r, d);
		const p = g.getAttribute("position");
		const n = g.getAttribute("normal");
		for (let i = 0; i < p.count; i++) {
			pos.push(p.getX(i) + x, p.getY(i) + y, p.getZ(i) + z);
			nrm.push(n.getX(i), n.getY(i), n.getZ(i));
		}
		g.dispose();
	}
	const out = new THREE.BufferGeometry();
	out.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	out.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
	return out;
}
const PUFF_STRIDE = 12;

export class Particles {
	readonly group = new THREE.Group();
	private glowMax: number;
	private puffMax: number;
	private glow: Float32Array;
	private puff: Float32Array;
	private glowCount = 0;
	private puffCount = 0;
	private glowGeo: THREE.InstancedBufferGeometry;
	private puffGeo: THREE.InstancedBufferGeometry;
	private gPos: THREE.InstancedBufferAttribute;
	private gVel: THREE.InstancedBufferAttribute;
	private gCol: THREE.InstancedBufferAttribute;
	private pPos: THREE.InstancedBufferAttribute;
	private pCol: THREE.InstancedBufferAttribute;
	private glowAttrs: THREE.InstancedBufferAttribute[];
	private puffAttrs: THREE.InstancedBufferAttribute[];
	readonly materials: THREE.Material[];
	/** Emission multiplier (quality). */
	rate = 1;

	constructor(glowMax: number, puffMax: number) {
		this.glowMax = glowMax;
		this.puffMax = puffMax;
		this.glow = new Float32Array(glowMax * GLOW_STRIDE);
		this.puff = new Float32Array(puffMax * PUFF_STRIDE);

		// --- glow
		const quad = new THREE.PlaneGeometry(2, 2);
		this.glowGeo = new THREE.InstancedBufferGeometry();
		this.glowGeo.index = quad.index;
		this.glowGeo.setAttribute("position", quad.getAttribute("position"));
		this.gPos = new THREE.InstancedBufferAttribute(
			new Float32Array(glowMax * 4),
			4,
		);
		this.gVel = new THREE.InstancedBufferAttribute(
			new Float32Array(glowMax * 4),
			4,
		);
		this.gCol = new THREE.InstancedBufferAttribute(
			new Float32Array(glowMax * 4),
			4,
		);
		for (const a of [this.gPos, this.gVel, this.gCol])
			a.setUsage(THREE.DynamicDrawUsage);
		this.glowGeo.setAttribute("iPos", this.gPos);
		this.glowGeo.setAttribute("iVel", this.gVel);
		this.glowGeo.setAttribute("iCol", this.gCol);
		this.glowGeo.instanceCount = 0;

		const gm = new THREE.MeshBasicNodeMaterial({
			transparent: true,
			depthWrite: false,
			blending: THREE.AdditiveBlending,
			fog: false,
		});
		gm.name = "glow";
		const iPos = attribute("iPos", "vec4");
		const iVel = attribute("iVel", "vec4");
		const iCol = attribute("iCol", "vec4");
		const corner = positionGeometry.xy;
		gm.vertexNode = Fn(() => {
			const c = cameraViewMatrix.mul(vec4(iPos.xyz, 1));
			const v = cameraViewMatrix.mul(vec4(iVel.xyz, 0)).xy;
			const sp = length(v);
			const dir = select(sp.greaterThan(1e-4), v.div(sp), vec2(1, 0));
			const perp = vec2(dir.y.negate(), dir.x);
			const size = iPos.w;
			const off = dir
				.mul(corner.x)
				.mul(size.add(sp.mul(0.5)))
				.add(perp.mul(corner.y).mul(size));
			// Shift the streak back so its head sits on the particle.
			const head = dir.mul(sp.mul(-0.5));
			return cameraProjectionMatrix.mul(vec4(c.xy.add(off).add(head), c.z, 1));
		})();
		const vCorner = varying(corner);
		const vCol = varying(iCol);
		const shape = smoothstep(1.0, 0.15, length(vCorner));
		gm.colorNode = vec4(vCol.rgb.mul(vCol.a), shape);
		gm.mrtNode = mrt({
			emissive: vec4(vCol.rgb.mul(vCol.a).mul(0.6), shape),
			normal: vec4(0, 0, 0, 0),
		});
		const glowMesh = new THREE.Mesh(this.glowGeo, gm);
		glowMesh.frustumCulled = false;
		glowMesh.renderOrder = 10;
		glowMesh.name = "glow-particles";

		// --- puffs
		const cloud = cloudGeometry();
		this.puffGeo = new THREE.InstancedBufferGeometry();
		this.puffGeo.setAttribute("position", cloud.getAttribute("position"));
		this.puffGeo.setAttribute("normal", cloud.getAttribute("normal"));
		this.pPos = new THREE.InstancedBufferAttribute(
			new Float32Array(puffMax * 4),
			4,
		);
		this.pCol = new THREE.InstancedBufferAttribute(
			new Float32Array(puffMax * 4),
			4,
		);
		this.pPos.setUsage(THREE.DynamicDrawUsage);
		this.pCol.setUsage(THREE.DynamicDrawUsage);
		this.puffGeo.setAttribute("iPos", this.pPos);
		this.puffGeo.setAttribute("iCol", this.pCol);
		this.puffGeo.instanceCount = 0;
		const pm = new THREE.MeshBasicNodeMaterial({
			transparent: true,
			depthWrite: false,
		});
		pm.name = "puff";
		const pp = attribute("iPos", "vec4");
		pm.positionNode = positionLocal
			.mul(vec3(pp.w, pp.w.mul(0.85), pp.w))
			.add(pp.xyz);
		const pcol = varying(attribute("iCol", "vec4"));
		pm.colorNode = Fn(() => {
			// Two flat tones: a bright top and a cool underside (toon look), then
			// a soft rim so the silhouette dissolves instead of reading as solid.
			const lit = step(0.1, dot(normalGeometry, PUFF_LIGHT));
			const tone = mix(vec3(0.8, 0.85, 0.97), vec3(1), lit);
			const facing = dot(normalView, positionViewDirection).max(0);
			const rim = smoothstep(0.04, 0.3, facing);
			// Self-lit and a little over 1 so tone mapping keeps it white.
			return vec4(pcol.rgb.mul(tone).mul(1.45), pcol.a.mul(rim));
		})();
		// Alpha 1: overwrite under the puff's normal blending (the scene pass
		// blends these targets per material), hiding glow and ink behind it.
		pm.mrtNode = mrt({
			emissive: vec4(0, 0, 0, 1),
			normal: vec4(0, 0, 0, 1),
		});
		const puffMesh = new THREE.Mesh(this.puffGeo, pm);
		puffMesh.frustumCulled = false;
		puffMesh.renderOrder = 9;
		puffMesh.name = "puff-particles";

		this.glowAttrs = [this.gPos, this.gVel, this.gCol];
		this.puffAttrs = [this.pPos, this.pCol];
		this.group.add(puffMesh, glowMesh);
		this.materials = [gm, pm];
	}

	spawnGlow(p: GlowSpawn): void {
		if (this.glowCount >= this.glowMax) return;
		const o = this.glowCount++ * GLOW_STRIDE;
		const a = this.glow;
		a[o] = p.x;
		a[o + 1] = p.y;
		a[o + 2] = p.z;
		a[o + 3] = p.vx;
		a[o + 4] = p.vy;
		a[o + 5] = p.vz;
		a[o + 6] = 0; // age
		a[o + 7] = p.life;
		a[o + 8] = p.size;
		a[o + 9] = p.r;
		a[o + 10] = p.g;
		a[o + 11] = p.b;
		a[o + 12] = p.stretch;
		a[o + 13] = p.gravity;
		a[o + 14] = p.drag;
	}

	spawnPuff(p: PuffSpawn): void {
		if (this.puffCount >= this.puffMax) return;
		const o = this.puffCount++ * PUFF_STRIDE;
		const a = this.puff;
		a[o] = p.x;
		a[o + 1] = p.y;
		a[o + 2] = p.z;
		a[o + 3] = p.vx;
		a[o + 4] = p.vy;
		a[o + 5] = p.vz;
		a[o + 6] = 0;
		a[o + 7] = p.life;
		a[o + 8] = p.size;
		a[o + 9] = p.r;
		a[o + 10] = p.g;
		a[o + 11] = p.b;
	}

	/** Advance particles. `cam` (camera world position) shrinks puffs that drift into the lens. */
	update(dt: number, cam?: { x: number; y: number; z: number }): void {
		// glow: integrate, compact dead ones, write GPU arrays
		const g = this.glow;
		const gp = this.gPos.array as Float32Array;
		const gv = this.gVel.array as Float32Array;
		const gc = this.gCol.array as Float32Array;
		let w = 0;
		for (let k = 0; k < this.glowCount; k++) {
			const o = k * GLOW_STRIDE;
			const age = (g[o + 6] as number) + dt;
			const life = g[o + 7] as number;
			if (age >= life) continue;
			const drag = Math.exp(-(g[o + 14] as number) * dt);
			g[o + 3] = (g[o + 3] as number) * drag;
			g[o + 4] = (g[o + 4] as number) * drag - (g[o + 13] as number) * dt;
			g[o + 5] = (g[o + 5] as number) * drag;
			g[o] = (g[o] as number) + (g[o + 3] as number) * dt;
			g[o + 1] = (g[o + 1] as number) + (g[o + 4] as number) * dt;
			g[o + 2] = (g[o + 2] as number) + (g[o + 5] as number) * dt;
			g[o + 6] = age;
			if (w !== k) g.copyWithin(w * GLOW_STRIDE, o, o + GLOW_STRIDE);
			const q = w * GLOW_STRIDE;
			const t = age / life;
			const fade = 1 - t * t;
			const st = g[q + 12] as number;
			gp[w * 4] = g[q] as number;
			gp[w * 4 + 1] = g[q + 1] as number;
			gp[w * 4 + 2] = g[q + 2] as number;
			gp[w * 4 + 3] = (g[q + 8] as number) * (1 - t * 0.5);
			gv[w * 4] = (g[q + 3] as number) * st;
			gv[w * 4 + 1] = (g[q + 4] as number) * st;
			gv[w * 4 + 2] = (g[q + 5] as number) * st;
			gc[w * 4] = g[q + 9] as number;
			gc[w * 4 + 1] = g[q + 10] as number;
			gc[w * 4 + 2] = g[q + 11] as number;
			gc[w * 4 + 3] = fade;
			w++;
		}
		this.glowCount = w;
		this.glowGeo.instanceCount = w;
		if (w > 0) {
			for (const a of this.glowAttrs) {
				a.clearUpdateRanges();
				a.addUpdateRange(0, w * 4);
				a.needsUpdate = true;
			}
		}

		// puffs
		const p = this.puff;
		const pp = this.pPos.array as Float32Array;
		const pc = this.pCol.array as Float32Array;
		w = 0;
		for (let k = 0; k < this.puffCount; k++) {
			const o = k * PUFF_STRIDE;
			const age = (p[o + 6] as number) + dt;
			const life = p[o + 7] as number;
			if (age >= life) continue;
			const drag = Math.exp(-4 * dt);
			p[o + 3] = (p[o + 3] as number) * drag;
			p[o + 4] = (p[o + 4] as number) * drag + 1.2 * dt;
			p[o + 5] = (p[o + 5] as number) * drag;
			p[o] = (p[o] as number) + (p[o + 3] as number) * dt;
			p[o + 1] = (p[o + 1] as number) + (p[o + 4] as number) * dt;
			p[o + 2] = (p[o + 2] as number) + (p[o + 5] as number) * dt;
			p[o + 6] = age;
			if (w !== k) p.copyWithin(w * PUFF_STRIDE, o, o + PUFF_STRIDE);
			const q = w * PUFF_STRIDE;
			const t = age / life;
			// Pop out fast, keep growing gently, dissolve (alpha) toward the end.
			const grow = Math.sqrt(Math.min(1, t / 0.25));
			const shrink = 1 - t * t * 0.35;
			const fade = (1 - t * t) * Math.min(1, t * 15);
			pp[w * 4] = p[q] as number;
			pp[w * 4 + 1] = p[q + 1] as number;
			pp[w * 4 + 2] = p[q + 2] as number;
			let near = 1;
			if (cam) {
				const dx = (p[q] as number) - cam.x;
				const dy = (p[q + 1] as number) - cam.y;
				const dz = (p[q + 2] as number) - cam.z;
				const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
				near = Math.min(1, Math.max(0, (d - 2.5) / 4));
			}
			pp[w * 4 + 3] =
				(p[q + 8] as number) * (0.4 + 0.9 * grow + 0.5 * t) * shrink * near;
			pc[w * 4] = p[q + 9] as number;
			pc[w * 4 + 1] = p[q + 10] as number;
			pc[w * 4 + 2] = p[q + 11] as number;
			pc[w * 4 + 3] = fade * 0.9;
			w++;
		}
		this.puffCount = w;
		this.puffGeo.instanceCount = w;
		if (w > 0) {
			for (const a of this.puffAttrs) {
				a.clearUpdateRanges();
				a.addUpdateRange(0, w * 4);
				a.needsUpdate = true;
			}
		}
	}

	clear(): void {
		this.glowCount = 0;
		this.puffCount = 0;
		this.glowGeo.instanceCount = 0;
		this.puffGeo.instanceCount = 0;
	}

	/** Put one dummy instance of each so shaders can be compiled up front. */
	primeForCompile(): void {
		this.glowGeo.instanceCount = 1;
		this.puffGeo.instanceCount = 1;
	}

	dispose(): void {
		this.glowGeo.dispose();
		this.puffGeo.dispose();
		for (const m of this.materials) m.dispose();
	}
}
