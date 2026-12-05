// STUB (owned by the sim agent, to be replaced): aim at a point ahead on the centreline.
import { sampleTrack } from "./track.ts";
import {
	Button,
	type Input,
	type Track,
	type TrackSample,
	type World,
} from "./types.ts";

const tmp = {} as TrackSample;

/** Deterministic bot driver. skill in [0,1]. */
export function botInput(
	world: World,
	track: Track,
	kartIndex: number,
	_skill: number,
): Input {
	const k = world.karts[kartIndex];
	if (!k) return { steer: 0, buttons: 0 };
	sampleTrack(track, k.s + 12, tmp);
	const want = Math.atan2(tmp.x - k.x, tmp.z - k.z);
	let d = want - k.yaw;
	while (d > Math.PI) d -= Math.PI * 2;
	while (d < -Math.PI) d += Math.PI * 2;
	return {
		steer: Math.max(-127, Math.min(127, Math.round(d * 200))),
		buttons: Button.Accel,
	};
}
