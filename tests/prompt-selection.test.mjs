import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { selectionEditor } from "../config/extensions/prompt-selection/editor.mjs";
import { piScope, sdk } from "../scripts/pi-package.mjs";

const { CustomEditor } = sdk;
const { KeybindingsManager } = await import(`${piScope}/pi-coding-agent/dist/core/keybindings.js`);
const { matchesKey, setKeybindings, stripTerminalSequences } = await import(`${piScope}/pi-tui/dist/index.js`);
const kb = KeybindingsManager.create(join(import.meta.dirname, "../examples"));
setKeybindings(kb);
const [left, right, up, down] = ["D", "C", "A", "B"].map(s => `\x1b[1;2${s}`);
const wordLeft = "\x1b[1;6D", wordRight = "\x1b[1;6C";
const undo = "\x1b[45;5u";

function fixture(text, overrides = {}) {
  const copies = [], errors = [];
  const Editor = selectionEditor(CustomEditor, matchesKey, overrides.copy ?? (async t => copies.push(t)), e => errors.push(e));
  const e = new Editor({ terminal: { rows: 20 }, requestRender() {} }, { borderColor: s => s }, kb);
  e.focused = true;
  e.setText(text);
  e.render(40);
  const keys = (...seq) => seq.forEach(s => e.handleInput(s));
  return { e, keys, copies, errors };
}

test("Pi routes the six submit keys and keeps Alt+Q for dequeue", () => {
  const { e, keys } = fixture("draft");
  const actions = [];
  e.onSubmit = () => actions.push("steer");
  e.onAction("app.message.followUp", () => actions.push("queue"));
  e.onAction("app.message.dequeue", () => actions.push("dequeue"));
  e.onExtensionShortcut = data => {
    if (!matchesKey(data, "ctrl+alt+s") && !matchesKey(data, "ctrl+alt+enter")) return false;
    actions.push("interrupt");
    return true;
  };
  for (const [data, expected] of [
    ["\x13", "steer"], ["\x1b[115;5u", "steer"], ["\x1b[13;5u", "steer"],
    ["\x1b\x13", "interrupt"], ["\x1b[115;7u", "interrupt"], ["\x1b[13;7u", "interrupt"],
    ["\x1bs", "queue"], ["\x1b[115;3u", "queue"], ["\x1b[13;3u", "queue"],
    ["\x1bq", "dequeue"],
  ]) {
    e.setText("draft");
    keys(data);
    assert.deepEqual(actions.splice(0), [expected], JSON.stringify(data));
  }
});

test("direction reversal, word movement, copy, and clear without a selection", () => {
  const { e, keys, copies } = fixture("one two");
  let cleared = false;
  e.onAction("app.clear", () => { cleared = true; });
  keys(left, left, right, "\x03");
  assert.deepEqual(copies, ["o"]);
  keys(right, wordLeft, "\x03");
  assert.equal(copies.at(-1), "two");
  keys(wordRight, "\x03");
  assert.equal(cleared, true);
  assert.equal(e.getText(), "one two");
});

test("Shift and Ctrl+Shift arrows highlight exactly the characters or words they copy", () => {
  for (const [motion, expected] of [[left, "o"], [wordLeft, "two"], [right, "o"], [wordRight, "one"]]) {
    const { e, keys, copies } = fixture("one two");
    if (motion === right || motion === wordRight) keys("\x1b[H");
    keys(motion);
    const row = e.render(40)[1];
    const highlight = row.match(/\x1b\[44m(.*?)\x1b\[49m/);
    assert.ok(highlight);
    assert.equal(stripTerminalSequences(highlight[1]), expected);
    keys("\x03");
    assert.deepEqual(copies, [expected]);
    assert.equal(e.getText(), "one two");
  }
});

test("a scrolled selection uses Pi 1.11 layout rows without the old row builder", () => {
  const { e, keys } = fixture("0\n1\n2\n3\n4\n5\n6\nlast");
  keys("\x1b[H", wordRight);
  // The release flake still uses Pi 1.10. Give its renderer the Pi 1.11 interface too.
  if (!e.getVisualLayout) {
    const buildRows = e.buildVisualLineMap.bind(e);
    e.getVisualLayout = width => ({ rows: buildRows(width) });
    e.buildVisualLineMap = undefined;
  }
  const rows = e.render(40);
  assert.ok(e.scrollOffset > 0);
  assert.match(rows.at(-2), /\x1b\[44mlast\x1b\[49m/);
});

test("vertical selection uses visible rows, stops before history, and highlights after resize", () => {
  const text = "abcdefghijklmno\nend";
  const { e, keys, copies } = fixture(text);
  e.addToHistory("different prompt");
  e.render(6);
  keys(up, up, "\x03");
  assert.equal(copies[0], "ijklmno\nend");
  keys(up, up, up, "\x03");
  assert.equal(copies[1], text);
  assert.equal(e.getText(), text);
  const rows = e.render(20);
  assert.match(rows[1], /\x1b\[44m/);
  assert.match(rows[2], /\x1b\[44mend/);
  assert.ok(stripTerminalSequences(rows[1]).includes("abcdefghijklmno"));
  keys(down, down, down);
  assert.equal(e.range(), undefined);
});

test("Ctrl+A selects the whole draft from a partial selection, including the final newline", () => {
  const draft = "one two three\n\nfour\n";
  const { e, keys, copies } = fixture(draft);
  e.render(6);
  keys(up, left, "\x01", "\x03");
  assert.deepEqual(copies, [draft]);
  keys("\x1b[97;5u", "new");
  assert.equal(e.getText(), "new");
  keys(undo);
  assert.equal(e.getText(), draft);
});

test("Ctrl+A on an empty draft leaves the clear shortcut available", () => {
  const { e, keys, copies } = fixture("");
  let cleared = false;
  e.onAction("app.clear", () => { cleared = true; });
  keys("\x01", "\x03");
  assert.equal(cleared, true);
  assert.deepEqual(copies, []);
});

test("Home and End extend from the same anchor to line or draft boundaries", () => {
  const { e, keys, copies } = fixture("top\nleft right\nend\n");
  keys("\x1b[A", "\x1b[A", "\x1b[C", "\x1b[C", "\x1b[C", "\x1b[C");
  assert.deepEqual(e.getCursor(), { line: 1, col: 4 });
  e.render(5);
  keys("\x1b[1;2H", "\x03", "\x1b[1;2F", "\x03", "\x1b[1;6H", "\x03", "\x1b[1;6F", "\x03");
  assert.deepEqual(copies, ["left", " right", "top\nleft", " right\nend\n"]);
});

test("Ctrl+X cuts in one undo step and otherwise delegates to message copy", async () => {
  const { e, keys, copies } = fixture("cut\nthis");
  let messageCopies = 0;
  e.onAction("app.message.copy", () => { messageCopies++; });
  keys("\x01", "\x18");
  await Promise.resolve();
  assert.deepEqual(copies, ["cut\nthis"]);
  assert.equal(e.getText(), "");
  assert.equal(messageCopies, 0);
  keys(undo, "\x18");
  assert.equal(e.getText(), "cut\nthis");
  assert.equal(messageCopies, 1);
});

test("a failed cut leaves the selection and draft intact", async () => {
  const { e, keys, errors } = fixture("abc", { copy: async () => { throw new Error("offline"); } });
  keys(left, "\x18");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors[0].message, "offline");
  assert.equal(e.getText(), "abc");
  assert.equal(e.selectedText(e.range()), "c");
});

test("a delayed cut does not delete a changed selection", async () => {
  const write = Promise.withResolvers();
  const { e, keys } = fixture("abc", { copy: () => write.promise });
  keys(left, "\x18", left);
  write.resolve();
  await write.promise;
  assert.equal(e.getText(), "abc");
  assert.equal(e.selectedText(e.range()), "bc");
});

test("copy failure preserves selection and text", async () => {
  const { e, keys, errors } = fixture("abc", { copy: async () => { throw new Error("offline"); } });
  keys(left, "\x03");
  await Promise.resolve();
  assert.equal(errors[0].message, "offline");
  assert.equal(e.selectedText(e.range()), "c");
  assert.equal(e.getText(), "abc");
});

for (const [label, edit, expected] of [
  ["type", (e, keys) => keys("x"), "abc x"],
  ["new line", (e, keys) => keys("\r"), "abc \n"],
  ["backspace", (e, keys) => keys("\x7f"), "abc "],
  ["delete", (e, keys) => keys("\x1b[3~"), "abc "],
  ["terminal paste", (e, keys) => keys("\x1b[200~", "x\ny", "\x1b[201~"), "abc x\ny"],
  ["clipboard paste", (e, keys) => { e.onPasteImage = () => e.insertTextAtCursor("x\ny"); keys("\x16"); }, "abc x\ny"],
]) {
  test(`${label} replaces the selection in one undo step`, () => {
    const { e, keys } = fixture("abc def");
    keys(wordLeft);
    edit(e, keys);
    assert.equal(e.getText(), expected);
    keys(undo);
    assert.equal(e.getText(), "abc def");
  });
}

test("copy expands a collapsed paste and preserves graphemes", () => {
  const { e, keys, copies } = fixture("e\u0301");
  keys(left, "\x03", "\x1b[C");
  assert.equal(copies[0], "e\u0301");
  const large = "x".repeat(1001);
  keys(`\x1b[200~${large}\x1b[201~`, left, "\x03", "y");
  assert.equal(copies[1], large);
  keys(undo);
  assert.equal(e.getExpandedText(), "e\u0301" + large);
});
