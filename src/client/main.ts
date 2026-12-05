// STUB (owned by the shell agent, to be replaced): boots straight into a solo race.
import { createLocalSession } from "../net/session.ts";
import {
	Button,
	emptyKartView,
	type Input,
	interpolateKart,
	type KartView,
} from "../sim/index.ts";
import { createRenderer } from "./render/index.ts";

const canvas = document.getElementById("view") as HTMLCanvasElement;
const seed = Number(new URLSearchParams(location.search).get("t") ?? 1);
const session = await createLocalSession({ seed, karts: 12 });
const renderer = await createRenderer(canvas, session.track, {
	quality: "high",
	calm: false,
});

const keys = new Set<string>();
window.addEventListener("keydown", (e) => keys.add(e.code));
window.addEventListener("keyup", (e) => keys.delete(e.code));
const readInput = (): Input => {
	const left = keys.has("ArrowLeft") || keys.has("KeyA");
	const right = keys.has("ArrowRight") || keys.has("KeyD");
	let buttons = 0;
	if (keys.has("ArrowUp") || keys.has("KeyW")) buttons |= Button.Accel;
	if (keys.has("ArrowDown") || keys.has("KeyS")) buttons |= Button.Brake;
	if (keys.has("Space")) buttons |= Button.Drift;
	return { steer: (right ? 127 : 0) - (left ? 127 : 0), buttons };
};

const resize = () =>
	renderer.resize(innerWidth, innerHeight, Math.min(devicePixelRatio, 2));
window.addEventListener("resize", resize);
resize();

const views: KartView[] = [];
let last = performance.now();
const loop = (now: number) => {
	session.setInput(readInput());
	const { prev, curr, alpha } = session.update(now);
	curr.karts.forEach((k, i) => {
		const a = prev.karts[i] ?? k;
		views[i] = interpolateKart(a, k, alpha, views[i] ?? emptyKartView());
	});
	renderer.render({
		karts: views,
		focus: session.localKart,
		dt: (now - last) / 1000,
	});
	last = now;
	requestAnimationFrame(loop);
};
requestAnimationFrame(loop);
