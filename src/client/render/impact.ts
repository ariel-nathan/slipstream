// Impact frames and hitstop: a render-only "punch" on big moments.
//
// Impact frame: for one or two rendered frames (time-based, ~12-40 ms) the
// post pass collapses the image to paper + ink with fat lines and radial
// speed lines (comic / anime style). The soft variant only flashes the ink
// lines bright and posterises a little.
//
// Hitstop: for 40-70 ms the camera stops smoothing (it rides rigidly with the
// kart, orientation held) and shoves in with a small FOV pulse, while visual
// animation time (wheels, bob, particles) slows almost to a stop. Then it
// eases back onto the true camera, so afterwards the view is exactly where it
// would have been. The sim never pauses: kart poses always come straight from
// the frame, only the camera and cosmetic animation are touched.
import * as THREE from "three/webgpu";
import type { KartView } from "../../sim/index.ts";
import type { PostUniforms } from "./post.ts";

/**
 * drift2 / drift3: a level-2 / level-3 drift boost was released.
 * bump: a hard collision. finish: crossed the finish line.
 * start: a perfect rocket start (soft).
 */
export type ImpactKind = "drift2" | "drift3" | "bump" | "finish" | "start";

interface Spec {
	/** Seconds the impact frame shows (the first frame always shows). */
	frame: number;
	/** Soft variant: bright ink flash instead of the two-tone frame. */
	soft: boolean;
	/** First half of the impact frame is a negative. */
	invert: boolean;
	/** Hitstop hold and ease-back, seconds. */
	hold: number;
	release: number;
	/** Camera shove toward the kart in metres (negative pulls back). */
	push: number;
	/** FOV pulse in degrees (narrower = punch in). */
	fov: number;
	/** Visual animation time scale during the hold. */
	anim: number;
}

const SPECS: Record<ImpactKind, Spec> = {
	drift2: {
		frame: 0.012,
		soft: true,
		invert: false,
		hold: 0.04,
		release: 0.08,
		push: 0.12,
		fov: 1.5,
		anim: 0.3,
	},
	start: {
		frame: 0.012,
		soft: true,
		invert: false,
		hold: 0.045,
		release: 0.1,
		push: 0.2,
		fov: 2,
		anim: 0.3,
	},
	drift3: {
		frame: 0.034,
		soft: false,
		invert: true,
		hold: 0.06,
		release: 0.1,
		push: 0.35,
		fov: 4,
		anim: 0.08,
	},
	bump: {
		frame: 0.026,
		soft: false,
		invert: false,
		hold: 0.055,
		release: 0.09,
		push: -0.3,
		fov: 2.5,
		anim: 0.05,
	},
	finish: {
		frame: 0.04,
		soft: false,
		invert: true,
		hold: 0.07,
		release: 0.16,
		push: 0.45,
		fov: 5,
		anim: 0.1,
	},
};

/** No more than one impact per this many seconds (the finish always plays). */
const MIN_GAP_MS = 600;

const smooth = (x: number) => {
	const t = Math.max(0, Math.min(1, x));
	return t * t * (3 - 2 * t);
};

export class Impacts {
	private spec: Spec | null = null;
	private kindNow: ImpactKind | null = null;
	private age = 0;
	private fresh = false;
	private lastAt = -Infinity;
	private seed = 0;
	// Camera pose captured on the first hitstop frame.
	private held = false;
	private c0 = new THREE.Vector3();
	private q0 = new THREE.Quaternion();
	private k0 = new THREE.Vector3();
	private fov0 = 70;

	/** Kind currently playing (debug / tests). */
	get kind(): ImpactKind | null {
		return this.kindNow;
	}

	/** Visual animation time scale for this frame (1 = normal). */
	get animScale(): number {
		const s = this.spec;
		return s && this.age < s.hold ? s.anim : 1;
	}

	/** Start an impact. Returns false if it was rate-limited. */
	trigger(kind: ImpactKind): boolean {
		const now = performance.now();
		if (kind !== "finish" && now - this.lastAt < MIN_GAP_MS) return false;
		this.lastAt = now;
		this.spec = SPECS[kind];
		this.kindNow = kind;
		this.fresh = true;
		this.age = 0;
		this.held = false;
		this.seed = Math.random() * 100;
		return true;
	}

	clear(): void {
		this.spec = null;
		this.kindNow = null;
		this.held = false;
	}

	/** Call once per rendered frame, before using animScale / apply*. */
	advance(dt: number): void {
		const s = this.spec;
		if (!s) return;
		if (this.fresh) {
			this.fresh = false;
			this.age = 0;
			return;
		}
		this.age += dt;
		if (this.age >= Math.max(s.frame, s.hold + s.release)) this.clear();
	}

	/**
	 * Hitstop camera: overrides the chase camera's output for this frame only
	 * (the chase camera's own state keeps running untouched).
	 */
	applyCamera(camera: THREE.PerspectiveCamera, k: KartView): void {
		const s = this.spec;
		if (!s) return;
		_k.set(k.x, k.y, k.z);
		if (!this.held) {
			this.held = true;
			this.c0.copy(camera.position);
			this.q0.copy(camera.quaternion);
			this.k0.copy(_k);
			this.fov0 = camera.fov;
		}
		// Respawned / teleported mid-hitstop: drop it.
		if (_k.distanceToSquared(this.k0) > 25 * 25) {
			this.clear();
			return;
		}
		// Held pose: ride rigidly with the kart, shove along the view.
		_hp.copy(this.c0).add(_k).sub(this.k0);
		_dir.set(k.x, k.y + 0.9, k.z).sub(_hp);
		const len = _dir.length();
		if (len > 1e-3) _dir.multiplyScalar(1 / len);
		const shove = smooth(this.age / 0.025);
		_hp.addScaledVector(_dir, s.push * shove);
		const heldFov = this.fov0 - s.fov * shove;
		const e = this.age <= s.hold ? 0 : smooth((this.age - s.hold) / s.release);
		camera.position.lerpVectors(_hp, _true.copy(camera.position), e);
		_tq.copy(camera.quaternion);
		// Orientation only half-holds: a full hold drifts several degrees off
		// mid-drift and the ease-back would read as a swing.
		camera.quaternion.slerpQuaternions(this.q0, _tq, 0.5 + 0.5 * e);
		camera.fov = heldFov + (camera.fov - heldFov) * e;
		camera.updateProjectionMatrix();
		camera.updateMatrixWorld();
	}

	/** Impact frame uniforms for this frame. */
	applyPost(u: PostUniforms): void {
		const s = this.spec && this.age < this.spec.frame ? this.spec : null;
		u.impact.value = s && !s.soft ? 1 : 0;
		u.flash.value = s?.soft ? 1 : 0;
		u.impactInvert.value = s?.invert && this.age < s.frame * 0.5 ? 1 : 0;
		u.impactSeed.value = this.seed;
	}
}

const _k = new THREE.Vector3();
const _hp = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _true = new THREE.Vector3();
const _tq = new THREE.Quaternion();
