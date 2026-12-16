import { copyToClipboard, CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { selectionEditor } from "./editor.mjs";

export default function (pi: ExtensionAPI) {
  let editor: { focused: boolean } | undefined;
  pi.events.on("session-reload:check", check => {
    if (editor && !editor.focused) (check as { reason: string }).reason = "menu";
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const Editor = selectionEditor(CustomEditor, matchesKey, copyToClipboard, (error: Error) => {
      ctx.ui.notify(`Copy failed: ${error.message}`, "error");
    });
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const component = new Editor(tui, theme, keys, { embedWorkingStatus: true });
      editor = component;
      return component;
    });
  });
}
