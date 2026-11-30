import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

/**
 * Emits command output to Pi's UI notification toast or stdio when running headlessly.
 */
export function notifyCommandOutput(
  ctx: ExtensionCommandContext,
  text: string,
  type: "info" | "warning" | "error" = "info",
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(text, type);
  } else if (type === "error" || type === "warning") {
    console.error(text);
  } else {
    console.log(text);
  }
}
