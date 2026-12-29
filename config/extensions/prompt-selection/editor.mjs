function moveToDraftEnd(editor) {
  editor.state.cursorLine = editor.state.lines.length - 1;
  editor.moveToLineEnd();
}

const movements = [
  ["shift+left", e => e.moveCursor(0, -1)],
  ["shift+right", e => e.moveCursor(0, 1)],
  ["shift+up", e => e.isOnFirstVisualLine() ? e.moveToLineStart() : e.moveCursor(-1, 0)],
  ["shift+down", e => e.isOnLastVisualLine() ? e.moveToLineEnd() : e.moveCursor(1, 0)],
  ["ctrl+shift+left", e => e.moveWordBackwards()],
  ["ctrl+shift+right", e => e.moveWordForwards()],
  ["shift+home", e => e.moveToLineStart()],
  ["shift+end", e => e.moveToLineEnd()],
  ["ctrl+shift+home", e => { e.state.cursorLine = 0; e.moveToLineStart(); }],
  ["ctrl+shift+end", moveToDraftEnd],
];

// Pi inserts zero-width cursor markers into otherwise plain editor rows.
function markedIndex(row, offset) {
  let index = offset;
  for (const match of row.matchAll(/\x1b_pi:[^\x07]*\x07/g)) {
    if (match.index >= index) break;
    index += match[0].length;
  }
  return index;
}

/**
 * @template {new (...args: any[]) => any} T
 * @param {T} Base
 * @returns {T}
 */
export function selectionEditor(Base, matchesKey, copy, reportError) {
  return class SelectionEditor extends Base {
    range() {
      if (!this.anchor) return;
      const cursor = this.getCursor();
      const order = cursor.line - this.anchor.line || cursor.col - this.anchor.col;
      if (order) return order < 0 ? [cursor, this.anchor] : [this.anchor, cursor];
    }

    selectedText([start, end]) {
      const lines = this.state.lines.slice(start.line, end.line + 1);
      lines[lines.length - 1] = lines.at(-1).slice(0, end.col);
      lines[0] = lines[0].slice(start.col);
      return this.expandPasteMarkers(lines.join("\n"));
    }

    removeRange([start, end]) {
      const lines = this.state.lines;
      const joined = lines[start.line].slice(0, start.col) + lines[end.line].slice(end.col);
      lines.splice(start.line, end.line - start.line + 1, joined);
      this.state.cursorLine = start.line;
      this.setCursorCol(start.col);
      this.lastAction = null;
      this.anchor = undefined;
    }

    deleteSelection(range) {
      this.cancelAutocomplete();
      this.exitHistoryBrowsing();
      this.pushUndoSnapshot();
      this.removeRange(range);
      this.onChange?.(this.getText());
    }

    async cutSelection(range) {
      const request = Symbol();
      const anchor = this.anchor;
      this.pendingCut = request;
      await copy(this.selectedText(range));
      if (this.pendingCut !== request || this.anchor !== anchor || !this.focused) return;
      this.deleteSelection(range);
      this.tui.requestRender();
    }

    // Pi snapshots before each insertion. Remove the selection after that snapshot so one undo restores the draft.
    replaceWith(insert) {
      if (!this.range()) return insert();
      this.lastAction = null;
      this.replaceOnSnapshot = true;
      try {
        return insert();
      } finally {
        this.replaceOnSnapshot = false;
      }
    }

    pushUndoSnapshot() {
      super.pushUndoSnapshot();
      const range = this.replaceOnSnapshot && this.range();
      if (range) this.removeRange(range);
    }

    insertCharacter(...args) { return this.replaceWith(() => super.insertCharacter(...args)); }
    addNewLine() { return this.replaceWith(() => super.addNewLine()); }
    handlePaste(text) { return this.replaceWith(() => super.handlePaste(text)); }
    insertTextAtCursor(text) { return this.replaceWith(() => super.insertTextAtCursor(text)); }

    setText(text) {
      this.anchor = undefined;
      super.setText(text);
    }

    handleMouse(event) {
      if (event.type === "click" && event.button === "left") this.anchor = undefined;
      return super.handleMouse(event);
    }

    handleInput(data) {
      this.pendingCut = undefined;
      if (this.isInPaste || data.includes("\x1b[200~")) return super.handleInput(data);
      if (matchesKey(data, "ctrl+a")) {
        this.cancelAutocomplete();
        moveToDraftEnd(this);
        this.anchor = this.isEditorEmpty() ? undefined : { line: 0, col: 0 };
        return;
      }
      const motion = movements.find(([key]) => matchesKey(data, key));
      if (motion) {
        this.anchor ??= this.getCursor();
        this.cancelAutocomplete();
        motion[1](this);
        if (!this.range()) this.anchor = undefined;
        return;
      }
      const range = this.range();
      if (!range) return super.handleInput(data);
      const matches = action => this.keybindings.matches(data, action);
      if (matches("tui.input.copy")) {
        void copy(this.selectedText(range)).catch(reportError);
        return;
      }
      if (matchesKey(data, "ctrl+x")) {
        void this.cutSelection(range).catch(reportError);
        return;
      }
      if (matches("app.clipboard.pasteImage")) return super.handleInput(data);
      if (matches("tui.editor.deleteCharBackward") || matches("tui.editor.deleteCharForward")) {
        this.deleteSelection(range);
        return;
      }
      const left = matches("tui.editor.cursorLeft");
      if (left || matches("tui.editor.cursorRight")) {
        const edge = range[left ? 0 : 1];
        this.state.cursorLine = edge.line;
        this.setCursorCol(edge.col);
      } else {
        super.handleInput(data);
      }
      this.anchor = undefined;
    }

    render(width) {
      const rows = super.render(width);
      const range = this.range();
      if (!range) return rows;
      // Pi 1.11 replaced buildVisualLineMap with a cached layout.
      const map = this.getVisualLayout?.(this.lastWidth)?.rows ?? this.buildVisualLineMap?.(this.lastWidth);
      if (!map) return rows;
      const [start, end] = range;
      const result = [...rows];
      const pad = Math.min(this.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
      for (let i = 0; i < this.renderedVisibleLineCount; i++) {
        const { logicalLine, startCol, length } = map[this.scrollOffset + i];
        if (logicalLine < start.line || logicalLine > end.line) continue;
        const from = logicalLine === start.line ? Math.max(0, start.col - startCol) : 0;
        const includesNewline = logicalLine < end.line && startCol + length === this.state.lines[logicalLine].length;
        const to = logicalLine === end.line ? Math.min(length, end.col - startCol) : length + Number(includesNewline);
        if (from >= to) continue;
        const row = rows[i + 1];
        const a = markedIndex(row, pad + from);
        const b = markedIndex(row, pad + to);
        result[i + 1] = row.slice(0, a) + "\x1b[44m" + row.slice(a, b) + "\x1b[49m" + row.slice(b);
      }
      return result;
    }
  };
}
