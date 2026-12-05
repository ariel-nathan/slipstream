/**
 * Sun shadows as cascaded shadow maps (three's CSMShadowNode).
 *
 * One shadow box that follows the camera makes shadows pop in and out along
 * its edges whenever the view turns (very visible in the title orbit). The
 * cascades instead cover the view frustum out to `far`: each cascade's box is
 * sized from the frustum alone (so turning never resizes it) and its centre is
 * snapped to shadow texels (so moving never shimmers). Cascades cross-fade
 * into each other and shadows fade out before `far`, so there is no hard edge
 * anywhere.
 */
import { CSMShadowNode } from "three/addons/csm/CSMShadowNode.js";
import { mix, positionView, smoothstep, uniform, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";
import type { Tier } from "../quality.ts";

/**
 * Cascade boxes are sized for this field of view, a little over the chase
 * camera's widest (boost + speed), so FOV changes never resize them.
 */
const BOUNDS_FOV = 82;
/** Cascade ends as fractions of `far`: sharp near the kart, coarse far away. */
const BREAKS = [0.1, 0.35, 1];
/** Shadow map size and shadow distance (m) per quality tier. */
const TIERS: Record<Tier, [number, number]> = {
	low: [1024, 200],
	medium: [1024, 260],
	high: [2048, 300],
};

const bounds = new THREE.PerspectiveCamera();

class SunCascades extends CSMShadowNode {
	readonly farU = uniform(300);

	// Overrides CSMShadowNode's private hook: build cascades from a fixed-FOV
	// copy of the camera instead of its live projection.
	_initCascades(): void {
		const cam = this.camera as THREE.PerspectiveCamera;
		bounds.fov = BOUNDS_FOV;
		bounds.aspect = cam.aspect;
		bounds.near = cam.near;
		bounds.far = cam.far;
		bounds.updateProjectionMatrix();
		this.mainFrustum?.setFromProjectionMatrix(
			bounds.projectionMatrix,
			this.maxFar,
		);
		this.mainFrustum?.split(this.breaks, this.frustums);
	}

	override setup(builder: THREE.NodeBuilder) {
		const shadow = super.setup(builder) as unknown as THREE.Node<"vec4">;
		const dist = positionView.z.negate();
		const fadeOut = smoothstep(this.farU.mul(0.7), this.farU, dist);
		return mix(shadow, vec4(1), fadeOut) as unknown as ReturnType<
			CSMShadowNode["setup"]
		>;
	}
}

export interface SunShadows {
	/** Shadow map size and distance for a quality tier. */
	setQuality(tier: Tier): void;
	/** Call each frame before rendering: re-fits cascades if the aspect changed. */
	update(camera: THREE.PerspectiveCamera): void;
}

export function createSunShadows(sun: THREE.DirectionalLight): SunShadows {
	const csm = new SunCascades(sun, {
		cascades: BREAKS.length,
		mode: "custom",
		lightMargin: 120,
		customSplitsCallback: (_n, _near, _far, breaks) => {
			breaks.push(...BREAKS);
		},
	});
	csm.fade = true;
	sun.shadow.shadowNode = csm;

	let aspect = 0;
	const refit = () => {
		if (csm.mainFrustum) csm.updateFrustums();
	};

	return {
		setQuality(tier) {
			const [size, far] = TIERS[tier];
			sun.shadow.mapSize.set(size, size);
			// Cascade lights clone sun.shadow when the first frame builds them.
			for (const l of csm.lights) l.shadow?.mapSize.set(size, size);
			csm.maxFar = far;
			csm.farU.value = csm.maxFar;
			refit();
		},
		update(camera) {
			if (camera.aspect !== aspect && csm.mainFrustum) {
				aspect = camera.aspect;
				refit();
			}
		},
	};
}
