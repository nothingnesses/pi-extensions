#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdk } from "../scripts/pi-package.mjs";

const { discoverAndLoadExtensions } = sdk;
const result = await discoverAndLoadExtensions([join(import.meta.dirname, "../config/extensions/interactive-questionnaire/index.ts")], import.meta.dirname, join(import.meta.dirname, "fixtures/agent"));
assert.deepEqual(result.errors, []);
const extension = result.extensions.find((candidate) => candidate.tools.has("ask_user_questions"));
assert.ok(extension, "Questionnaire extension was not loaded.");
const tool = extension.tools.get("ask_user_questions").definition;
const questionSchema = tool.parameters.properties.questions.items;
assert.ok(questionSchema.required.includes("description"));
assert.ok(questionSchema.required.includes("recommendation"));
assert.ok(questionSchema.properties.options.items.required.includes("description"));

const questions = [
  {
    id: "scope",
    type: "single",
    header: "Scope",
    prompt: "Which scope?",
    description: "The scope controls which fixture paths are covered.",
    recommendation: "Use the large scope because the fixture needs both paths.",
    options: [
      { id: "small", label: "Small", description: "Covers one fixture path." },
      { id: "large", label: "Large", description: "Covers both fixture paths.", recommended: true },
    ],
  },
  {
    id: "checks",
    type: "multiple",
    header: "Checks",
    prompt: "Which checks?",
    description: "The selected checks run before fixture acceptance.",
    recommendation: "Run tests and lint because they detect different defects.",
    options: [
      { id: "tests", label: "Tests", description: "Checks runtime behavior.", recommended: true },
      { id: "lint", label: "Lint", description: "Checks static rules.", recommended: true },
    ],
  },
  {
    id: "delivery",
    type: "single",
    header: "Delivery",
    prompt: "How should this be delivered?",
    description: "Delivery controls how the fixture result persists.",
    recommendation: "Commit the result because it must persist in the repository.",
    options: [{ id: "commit", label: "Commit", description: "Records the fixture in Git.", recommended: true }],
  },
];

let renders = 0;
const scrolledLines = [];
const tui = {
  scrollBy: lines => scrolledLines.push(lines),
  terminal: { rows: 24, columns: 72 },
  requestRender: () => { renders++; },
};
const theme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
};
const ui = {
  custom: async (factory) => {
    let completed;
    const component = await factory(tui, theme, {}, (value) => { completed = value; });
    component.focused = true;
    assert.match(component.render(72).join("\n"), /Question 1 of 3 \[scope\]/);
    component.handleInput("\x1b[B");
    component.handleInput(" ");
    assert.match(component.render(72).join("\n"), /Question 2 of 3 \[checks\]/);
    component.handleInput(" ");
    component.handleInput("\x1b[B");
    component.handleInput(" ");
    component.handleInput("\x1b[C");
    assert.match(component.render(72).join("\n"), /Question 3 of 3 \[delivery\]/);
    component.handleInput("\x1b[B");
    component.handleInput(" ");
    for (const character of "custom") component.handleInput(character);
    component.handleInput("\r");
    for (const character of "answer") component.handleInput(character);
    assert.match(component.render(120).join("\n"), /Ctrl\+Enter, Ctrl\+S or Esc save answer/);
    component.handleInput("\x1b[13;5u");
    assert.doesNotMatch(component.render(72).join("\n"), /Custom answer:|Submit these answers\?/);
    component.handleInput("\x1b");
    assert.match(component.render(72).join("\n"), /Discard this questionnaire\?/);
    assert.match(component.render(72).join("\n"), /> \(\*\) Return to questionnaire/);
    component.handleInput("\x1b[B");
    component.handleInput("\x1b");
    assert.match(component.render(72).join("\n"), /Question 3 of 3 \[delivery\]/);
    component.handleInput("\x1b[27;5;13~");
    assert.equal(completed, undefined, "Ctrl+Enter bypassed submission confirmation.");
    assert.match(component.render(72).join("\n"), /Submit these answers\?/);
    assert.match(component.render(72).join("\n"), /> \(\*\) Return to questionnaire/);
    component.handleInput("\x1b[B");
    component.handleInput("\r");
    assert.ok(completed, "Enter did not confirm questionnaire submission.");
    component.dispose?.();
    return completed;
  },
};

const controller = new AbortController();
const toolResult = await tool.execute("fixture", { questions }, controller.signal, undefined, { mode: "tui", ui });
assert.equal(toolResult.details.cancelled, false);
assert.deepEqual(toolResult.details.answers, [
  {
    questionId: "scope",
    selectedOptionIds: ["large"],
    selectedOptions: [{ id: "large", label: "Large" }],
  },
  {
    questionId: "checks",
    selectedOptionIds: ["tests", "lint"],
    selectedOptions: [
      { id: "tests", label: "Tests" },
      { id: "lint", label: "Lint" },
    ],
  },
  {
    questionId: "delivery",
    selectedOptionIds: [],
    selectedOptions: [],
    customText: "custom\nanswer",
  },
]);
assert.match(toolResult.content[0].text, /delivery: wrote "custom\\nanswer"/);

const keys = {
  up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C",
  enter: "\r", escape: "\x1b", ctrlEnter: "\x1b[27;5;13~", ctrlS: "\x13", shiftEnter: "\x1b[13;2u",
};
async function exercise(fixtureQuestions, run) {
  const originalQuestions = structuredClone(fixtureQuestions);
  const result = await tool.execute("submit-fixture", { questions: fixtureQuestions }, undefined, undefined, {
    mode: "tui",
    ui: {
      custom: async (factory) => {
        let completed;
        const component = await factory(tui, theme, {}, (value) => { completed = value; });
        component.focused = true;
        try {
          run({
            press: (...names) => names.forEach((name) => component.handleInput(keys[name] ?? name)),
            text: (text) => [...text].forEach((character) => component.handleInput(character)),
            screen: () => component.render(120).join("\n"),
            pending: () => assert.equal(completed, undefined, "Questionnaire completed too early."),
            component,
          });
          assert.equal(completed, undefined, "Submission bypassed confirmation.");
          const screen = () => component.render(120).join("\n");
          assert.match(screen(), /Submit these answers\?/);
          assert.match(screen(), /> \(\*\) Return to questionnaire/);
          for (const width of [1, 20, 40, 72]) {
            assert.ok(component.render(width).every((line) => line.length <= width));
          }
          component.handleInput(keys.ctrlEnter);
          component.handleInput(keys.ctrlS);
          assert.equal(completed, undefined, "A submission shortcut bypassed the safe default.");
          assert.match(screen(), /> \(\*\) Return to questionnaire/);
          component.handleInput(keys.enter);
          assert.equal(completed, undefined, "Return submitted the questionnaire.");
          assert.match(screen(), /> Submit answers/);
          const returnedScreen = screen();
          component.handleInput(keys.ctrlEnter);
          component.handleInput(keys.right);
          assert.match(screen(), /> \(\*\) Submit answers/);
          component.handleInput(keys.left);
          assert.match(screen(), /> \(\*\) Return to questionnaire/);
          component.handleInput(keys.down);
          component.handleInput(keys.escape);
          assert.equal(completed, undefined, "Escape submitted the questionnaire.");
          assert.equal(screen(), returnedScreen);
          component.handleInput(keys.enter);
          assert.match(screen(), /> \(\*\) Return to questionnaire/);
          component.handleInput(keys.down);
          component.handleInput(keys.ctrlEnter);
          component.handleInput(keys.ctrlS);
          assert.equal(completed, undefined, "A submission shortcut replaced explicit confirmation.");
          component.handleInput(keys.enter);
          assert.ok(completed, "Enter did not confirm questionnaire submission.");
          return completed;
        } finally {
          component.dispose?.();
        }
      },
    },
  });
  assert.deepEqual(fixtureQuestions, originalQuestions);
  assert.deepEqual(result.details.questions, originalQuestions);
  assert.equal(result.details.cancelled, false);
  return result;
}

for (const question of [questions[0], questions[1]]) {
  const result = await exercise([question], ({ press, screen, pending, component }) => {
    assert.match(screen(), /\n  Submit answers\n/);
    press("enter");
    pending();
    press("down", "down", "down");
    assert.match(screen(), /\n\n> Submit answers\n/);
    press(" ");
    pending();
    press("up");
    assert.match(screen(), /> .*Other, write my own answer/);
    press("down");
    for (const width of [1, 20, 40, 72]) {
      assert.ok(component.render(width).every((line) => line.length <= width));
    }
    component.invalidate();
    assert.match(screen(), /> Submit answers/);
    press("enter");
  });
  assert.deepEqual(result.details.answers, [{
    questionId: question.id,
    selectedOptionIds: [question.options[0].id],
    selectedOptions: [{ id: question.options[0].id, label: question.options[0].label }],
  }]);
}

const customOnlyResult = await exercise([questions[2]], ({ press, text, screen, pending }) => {
  press("enter", "down", "enter");
  text("custom");
  press("shiftEnter");
  assert.match(screen(), /Custom answer:/);
  text("only");
  press("ctrlS");
  pending();
  assert.doesNotMatch(screen(), /Custom answer:|Submit these answers\?/);
  assert.match(screen(), /Ctrl\+Enter or Ctrl\+S review submission/);
  press("\x1b[115;5u");
  pending();
  assert.match(screen(), /Submit these answers\?/);
  press("escape", "down", "enter");
});
assert.deepEqual(customOnlyResult.details.answers, [{
  questionId: "delivery", selectedOptionIds: [], selectedOptions: [], customText: "custom\nonly",
}]);

const navigationResult = await exercise([questions[2]], ({ press, text, screen, pending }) => {
  const initialScreen = screen();
  press("j");
  assert.match(screen(), /> .*Other, write my own answer/);
  press("k");
  assert.equal(screen(), initialScreen);
  const start = scrolledLines.length;
  press("\x1b[1;2A", "\x1b[1;2B", "J", "K", "\x1b[106;2u", "\x1b[107;2u");
  assert.deepEqual(scrolledLines.slice(start), [-1, 1, 1, -1, 1, -1]);
  assert.equal(screen(), initialScreen);

  press("j", "enter");
  text("abc");
  press("enter");
  text("def");
  press("\x1b[1;2A");
  assert.match(screen(), /\x1b\[44mdef/);
  press("J");
  press("enter");
  text("tail");
  press("up", "\x1b[1;2B", "k", "j", "K");
  assert.equal(scrolledLines.length, start + 6);
  press("ctrlEnter", "j", "enter");
  const confirmation = screen();
  press("j");
  assert.match(screen(), /> \(\*\) Submit answers/);
  press("K", "\x1b[1;2B");
  assert.deepEqual(scrolledLines.slice(start + 6), [-1, 1]);
  assert.match(screen(), /> \(\*\) Submit answers/);
  press("k");
  assert.equal(screen(), confirmation);
  pending();
});
assert.equal(navigationResult.details.answers[0].customText, "abcJkjK");

const incompleteResult = await exercise(questions.slice(0, 2), ({ press, text, screen, pending }) => {
  assert.doesNotMatch(screen(), /Submit answers/);
  press("ctrlS");
  pending();
  assert.match(screen(), /Submission is available only on the final question/);
  press("right", "down", "down", "down", "enter");
  pending();
  assert.match(screen(), /Answer these questions before submission: scope, checks\./);
  assert.doesNotMatch(screen(), /Submit these answers\?/);
  press("ctrlS");
  pending();
  assert.match(screen(), /Answer these questions before submission: scope, checks\./);
  assert.doesNotMatch(screen(), /Submit these answers\?/);
  press("up", "up", "up", "enter", "down", "enter", "down", "enter");
  text("extra");
  press("\x1b[106;5u");
  text("notes");
  assert.match(screen(), /Custom answer:/);
  assert.doesNotMatch(screen(), /Submit answers/);
  press("ctrlEnter");
  pending();
  assert.doesNotMatch(screen(), /Custom answer:|Submit these answers\?/);
  press("down", "enter");
  pending();
  assert.match(screen(), /Answer these questions before submission: scope\./);
  assert.match(screen(), /\[x\] Tests/);
  assert.match(screen(), /\[x\] Lint/);
  assert.match(screen(), /extra\n\s+notes/);
  press("escape", "enter");
  pending();
  assert.match(screen(), /> Submit answers/);
  press("escape", "down", "escape");
  assert.match(screen(), /> Submit answers/);
  press("left");
  assert.doesNotMatch(screen(), /Submit answers/);
  press("enter");
  pending();
  assert.match(screen(), /> Submit answers/);
  assert.match(screen(), /\[x\] Tests/);
  assert.match(screen(), /\[x\] Lint/);
  press("up", "enter");
  assert.match(screen(), /Custom answer:/);
  press("escape", "down", "enter");
});
assert.deepEqual(incompleteResult.details.answers, [
  { questionId: "scope", selectedOptionIds: ["small"], selectedOptions: [{ id: "small", label: "Small" }] },
  {
    questionId: "checks",
    selectedOptionIds: ["tests", "lint"],
    selectedOptions: [{ id: "tests", label: "Tests" }, { id: "lint", label: "Lint" }],
    customText: "extra\nnotes",
  },
]);
assert.doesNotMatch(incompleteResult.content[0].text, /Submit answers/);

const cancellationUi = {
  custom: async (factory) => {
    let completed;
    const component = await factory(tui, theme, {}, (value) => { completed = value; });
    component.focused = true;
    component.handleInput("\x1b[B");
    component.handleInput(" ");
    component.handleInput("\x1b");
    assert.equal(completed, undefined, "Escape cancelled without confirmation.");
    assert.match(component.render(72).join("\n"), /> \(\*\) Return to questionnaire/);
    component.handleInput("\x1b[B");
    component.handleInput(keys.ctrlS);
    assert.equal(completed, undefined, "Ctrl+S discarded the answers.");
    component.handleInput("\r");
    assert.equal(completed.cancelled, true);
    component.dispose?.();
    return completed;
  },
};
const cancelledResult = await tool.execute("cancel-fixture", { questions: [questions[0]] }, undefined, undefined, { mode: "tui", ui: cancellationUi });
assert.equal(cancelledResult.details.cancelled, true);
assert.deepEqual(cancelledResult.details.answers, [{
  questionId: "scope",
  selectedOptionIds: ["large"],
  selectedOptions: [{ id: "large", label: "Large" }],
}]);

for (const invalidQuestions of [
  [{ ...questions[0], description: "" }],
  [{ ...questions[0], recommendation: "" }],
  [{ ...questions[0], options: [{ ...questions[0].options[0], description: "" }] }],
]) {
  await assert.rejects(
    tool.execute("invalid-fixture", { questions: invalidQuestions }, undefined, undefined, { mode: "tui", ui }),
    /context|recommendation with reasoning|consequences/,
  );
}

const reloadFixture = mkdtempSync(join(tmpdir(), "pi-questionnaire-reload-"));
try {
  const entryPath = join(reloadFixture, "index.ts");
  const statePath = join(reloadFixture, "state.ts");
  writeFileSync(entryPath, `
    import { version } from "./state.ts";
    import { Type } from "typebox";
    export default function (pi) {
      pi.registerTool({
        name: "questionnaire_reload_probe",
        label: "Questionnaire reload probe",
        description: "Report the reloaded state module version.",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: String(version) }], details: { version } };
        },
      });
    }
  `);
  writeFileSync(statePath, "export const version: number = 1;\n");
  const firstLoad = await discoverAndLoadExtensions([entryPath], reloadFixture, join(reloadFixture, "agent"));
  assert.deepEqual(firstLoad.errors, []);
  const firstProbe = firstLoad.extensions[0].tools.get("questionnaire_reload_probe").definition;
  assert.equal((await firstProbe.execute()).details.version, 1);

  writeFileSync(statePath, "export const version: number = 2;\n");
  const secondLoad = await discoverAndLoadExtensions([entryPath], reloadFixture, join(reloadFixture, "agent"));
  assert.deepEqual(secondLoad.errors, []);
  const secondProbe = secondLoad.extensions[0].tools.get("questionnaire_reload_probe").definition;
  assert.equal((await secondProbe.execute()).details.version, 2);
} finally {
  rmSync(reloadFixture, { recursive: true, force: true });
}

assert.ok(renders > 0);
console.log("Interactive questionnaire tool passed.");
