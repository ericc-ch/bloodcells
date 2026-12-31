// Tells Blood's boot script where the WASM file is. Its name contains a hash, so the page cannot know it.
import wasmUrl from "./bloodcells.wasm?url";

document.getElementById("app")!.dataset.bwSrc = wasmUrl;
