// Asynchronous pipeline compilation.
//
// three.js builds a render pipeline synchronously the first time an object is
// drawn with it, unless it goes through compileAsync(). compileAsync() only
// covers the scene pass, though: the shadow pass and the post chain (bloom,
// SMAA, the outline RTT, the output quad) still compiled on the first real
// frames. On WebGPU (Dawn, D3D12 on Windows) a synchronous pipeline blocks the
// GPU process, and the main thread then stalls on its next frame: 19 such
// pipelines cost a ~450 ms freeze just after the title faded in.
//
// asyncPipelines() makes every render pipeline compile asynchronously
// (createRenderPipelineAsync on WebGPU, KHR_parallel_shader_compile on WebGL2).
// The renderer already skips an object whose pipeline is not ready, so a late
// pipeline costs a brief pop-in rather than a hitch. warm() renders the whole
// frame until nothing new compiles, so the shell never shows that pop-in.
import type * as THREE from "three/webgpu";

interface PipelinesInternal {
	getForRender(
		renderObject: unknown,
		promises?: Promise<void>[] | null,
	): unknown;
}

export interface PipelineTracker {
	/** While true, new pipelines compile synchronously (the three.js default). */
	sync: boolean;
	/** Render pipelines started so far (to tell when a frame added none). */
	readonly started: number;
	/**
	 * Resolves once every pipeline started so far is ready (or has been out
	 * for LOST_MS: see there).
	 */
	settled(): Promise<void>;
}

/**
 * A pipeline promise still out after this long (ms) and this many animation
 * frames counts as settled. One whose object was freed mid-compile never
 * settles (WebGL polls a deleted program forever) and must not hold every
 * later warm-up with it. Frames as well as time: WebGL polls for its compiles
 * from requestAnimationFrame, so while frames stall (a hidden or occluded
 * page) a compile is late, not lost.
 */
const LOST_MS = 5000;
const LOST_FRAMES = 120;

export function asyncPipelines(
	renderer: THREE.WebGPURenderer,
): PipelineTracker {
	/** Pending pipeline promises: when each started (ms, frame count). */
	const pending = new Map<Promise<void>, { at: number; frame: number }>();
	let started = 0;
	let frames = 0;
	let tick: Promise<void> | null = null;
	/** Resolves on the next animation frame (shared by concurrent waits). */
	const nextFrame = () => {
		tick ??= new Promise<void>((resolve) => {
			requestAnimationFrame(() => {
				frames++;
				tick = null;
				resolve();
			});
		});
		return tick;
	};
	let lostNoted = false;
	const tracker: PipelineTracker = {
		sync: false,
		get started() {
			return started;
		},
		async settled() {
			while (pending.size > 0) {
				const now = performance.now();
				for (const [p, s] of pending) {
					if (now - s.at < LOST_MS || frames - s.frame < LOST_FRAMES) continue;
					pending.delete(p);
					if (!lostNoted) {
						lostNoted = true;
						console.debug(
							"[render] a pipeline compile never settled; stopped waiting for it",
						);
					}
				}
				if (pending.size === 0) break;
				await Promise.race([Promise.all(pending.keys()), nextFrame()]);
			}
		},
	};
	// Private three.js API (r187): Pipelines.getForRender(renderObject,
	// promises). A promises array switches it to the async path that
	// compileAsync() uses.
	const pipelines = (renderer as unknown as { _pipelines?: PipelinesInternal })
		._pipelines;
	if (pipelines && typeof pipelines.getForRender === "function") {
		const getForRender = pipelines.getForRender.bind(pipelines);
		const scratch: Promise<void>[] = [];
		pipelines.getForRender = (renderObject, promises = null) => {
			if (promises || tracker.sync) return getForRender(renderObject, promises);
			const out = getForRender(renderObject, scratch);
			for (const p of scratch) {
				started++;
				pending.set(p, { at: performance.now(), frame: frames });
				void p.finally(() => pending.delete(p));
			}
			scratch.length = 0;
			return out;
		};
	} else {
		console.warn("[render] async pipelines unavailable (three.js changed?)");
	}
	return tracker;
}
