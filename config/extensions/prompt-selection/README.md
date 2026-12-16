# Prompt selection

Ctrl+A selects the whole draft. Home still moves the cursor to the start of the current line.

Shift+Left and Shift+Right select characters in the draft. Shift+Up and Shift+Down select text by visible line. Ctrl+Shift+Left and Ctrl+Shift+Right select to the next word boundary.

Shift+Home and Shift+End select to the start or end of the current line, even if it wraps. Ctrl+Shift+Home and Ctrl+Shift+End select to the start or end of the draft.

Ctrl+C copies the selection to the system clipboard. Ctrl+X cuts the selection only after the clipboard write succeeds. Without a selection, Ctrl+C keeps its clear or exit action, and Ctrl+X keeps its message copy action.

Ctrl+V and terminal paste replace the selection. Mouse selection and transcript shortcuts keep their usual behaviour.

The extension depends on Pi editor internals. After a Pi upgrade, run `scripts/pi-node --test tests/prompt-selection.test.mjs` from the repository root.
