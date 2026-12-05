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
	/** Resolves once every pipeline started so far is ready. */
	settled(): Promise<void>;
}

export function asyncPipelines(
	renderer: THREE.WebGPURenderer,
): PipelineTracker {
	const pending = new Set<Promise<void>>();
	let started = 0;
	const tracker: PipelineTracker = {
		sync: false,
		get started() {
			return started;
		},
		async settled() {
			while (pending.size > 0) await Promise.all(pending);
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
				pending.add(p);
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
