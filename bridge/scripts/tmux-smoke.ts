import { tmuxSmoke } from "../test/tmux-fixture.js";

await tmuxSmoke();
console.log("Managed Linux tmux smoke passed.");
