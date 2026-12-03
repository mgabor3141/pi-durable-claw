// For `rig.ts --bridge <file>`: the host loads that built bridge (`dist/bridge.js` of a pi-durable-t3 checkout) in
// place of the installed one. What the bundle imports is resolved as for the installed bridge, so there is still one
// copy of each pi package and of Effect in the process. This holds for a bridge built as one file, as it is: a second
// file's imports would resolve from its own checkout.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const override = pathToFileURL(process.env.CLAW_RIG_BRIDGE).href;
let installed;
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@mgabor3141/pi-durable-t3") {
			installed ??= nextResolve(specifier, context).url;
			return { url: override, format: "module", shortCircuit: true };
		}
		if (context.parentURL === override && installed !== undefined && !specifier.startsWith(".") && !specifier.startsWith("node:") && !specifier.startsWith("file:")) {
			return nextResolve(specifier, { ...context, parentURL: installed });
		}
		return nextResolve(specifier, context);
	},
});
