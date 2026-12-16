#!/usr/bin/env node

import assert from "node:assert/strict";
import { QuestionnaireState } from "../config/extensions/interactive-questionnaire/state.ts";

const questions = [
  {
    id: "scope",
    type: "single",
    prompt: "Which scope?",
    description: "The scope controls the fixture size.",
    recommendation: "Use large because it covers both paths.",
    options: [
      { id: "small", label: "Small", description: "Covers one path." },
      { id: "large", label: "Large", description: "Covers both paths.", recommended: true },
    ],
  },
  {
    id: "checks",
    type: "multiple",
    prompt: "Which checks?",
    description: "Checks catch fixture defects.",
    recommendation: "Run tests and lint because they catch different defects.",
    options: [
      { id: "tests", label: "Tests", description: "Runs behavior checks.", recommended: true },
      { id: "lint", label: "Lint", description: "Runs static checks.", recommended: true },
    ],
  },
  {
    id: "delivery",
    type: "single",
    prompt: "How should this be delivered?",
    description: "Delivery controls how the fixture is recorded.",
    recommendation: "Commit the result because the fixture must persist.",
    options: [{ id: "commit", label: "Commit", description: "Records the fixture in Git.", recommended: true }],
  },
];

const state = new QuestionnaireState(questions);
assert.equal(state.currentQuestion.id, "scope");
assert.equal(state.canSubmit, false);

state.moveOption(1);
assert.deepEqual(state.activateOption(), { action: "selected", advanced: true });
assert.equal(state.currentQuestion.id, "checks");
assert.equal(state.isOptionSelected("scope", "large"), true);

state.activateOption();
state.moveOption(1);
state.activateOption();
assert.equal(state.currentQuestion.id, "checks");
assert.equal(state.isOptionSelected("checks", "tests"), true);
assert.equal(state.isOptionSelected("checks", "lint"), true);

state.moveQuestion(1);
assert.equal(state.currentQuestion.id, "delivery");
assert.equal(state.canSubmit, false);

state.moveOption(1);
assert.deepEqual(state.activateOption(), { action: "edit", initialText: "" });
assert.equal(state.moveQuestion(-1), false);
state.finishEditing("  Send a patch\nwith notes  ");
assert.equal(state.currentAnswer.customText, "Send a patch\nwith notes");
assert.equal(state.canSubmit, true);

const answersBeforeCancellation = state.resultAnswers();
assert.equal(state.requestCancellation(), true);
assert.equal(state.confirmingCancellation, true);
assert.equal(state.cancellationOptionIndex, 0);
assert.equal(state.canSubmit, false);
assert.equal(state.moveQuestion(-1), false);
assert.equal(state.confirmCancellation(), false);
assert.equal(state.confirmingCancellation, false);
assert.deepEqual(state.resultAnswers(), answersBeforeCancellation);

assert.equal(state.requestCancellation(), true);
assert.equal(state.moveCancellationOption(1), true);
assert.equal(state.cancellationOptionIndex, 1);
assert.equal(state.confirmCancellation(), true);
assert.deepEqual(state.resultAnswers(), answersBeforeCancellation);
assert.equal(state.dismissCancellation(), true);

state.moveQuestion(-2);
assert.equal(state.currentQuestion.id, "scope");
state.moveOption(-1);
state.activateOption();
assert.equal(state.currentQuestion.id, "checks");
assert.equal(state.isOptionSelected("scope", "small"), true);
assert.equal(state.isOptionSelected("scope", "large"), false);

state.moveQuestion(1);
assert.equal(state.canSubmit, true);
assert.deepEqual(state.resultAnswers(), [
  {
    questionId: "scope",
    selectedOptionIds: ["small"],
    selectedOptions: [{ id: "small", label: "Small" }],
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
    customText: "Send a patch\nwith notes",
  },
]);

state.moveOption(-1);
state.activateOption();
assert.equal(state.currentAnswer.selectedOptionIds[0], "commit");
assert.equal(state.currentAnswer.customText, undefined);

const navigation = new QuestionnaireState(questions);
navigation.moveOption(100);
assert.equal(navigation.optionIndex, questions[0].options.length);
assert.equal(navigation.submitFocused, false);
navigation.moveQuestion(2);
navigation.moveOption(100);
assert.equal(navigation.submitFocused, true);
assert.equal(navigation.moveOption(1), false);
assert.deepEqual(navigation.activateOption(), { action: "none" });
assert.deepEqual(navigation.resultAnswers(), []);
assert.deepEqual(navigation.missingQuestionIds, ["scope", "checks", "delivery"]);
assert.equal(navigation.canSubmit, false);
navigation.moveOption(-1);
assert.equal(navigation.submitFocused, false);
assert.deepEqual(navigation.activateOption(), { action: "edit", initialText: "" });
navigation.finishEditing("Final notes");
navigation.moveOption(1);
const captured = navigation.resultAnswers();
navigation.moveQuestion(-1);
assert.equal(navigation.submitFocused, false);
navigation.activateOption();
navigation.moveOption(2);
navigation.activateOption();
navigation.finishEditing("Extra checks\nwith notes");
navigation.moveQuestion(1);
assert.equal(navigation.submitFocused, true);
assert.deepEqual(navigation.resultAnswers().at(-1), captured[0]);
assert.equal(navigation.canSubmit, false);
navigation.requestCancellation();
assert.deepEqual(navigation.activateOption(), { action: "none" });
assert.equal(navigation.confirmCancellation(), false);
assert.equal(navigation.submitFocused, true);
navigation.moveQuestion(-2);
navigation.moveOption(-2);
navigation.activateOption();
navigation.moveQuestion(1);
assert.equal(navigation.submitFocused, true);
assert.equal(navigation.canSubmit, true);
const beforeActivation = navigation.resultAnswers();
assert.deepEqual(navigation.activateOption(), { action: "none" });
assert.deepEqual(navigation.resultAnswers(), beforeActivation);
assert.deepEqual(beforeActivation[1], {
  questionId: "checks",
  selectedOptionIds: ["tests"],
  selectedOptions: [{ id: "tests", label: "Tests" }],
  customText: "Extra checks\nwith notes",
});

for (const question of [questions[0], questions[1]]) {
  const singlePage = new QuestionnaireState([question]);
  singlePage.activateOption();
  singlePage.moveOption(100);
  assert.equal(singlePage.submitFocused, true);
  assert.equal(singlePage.canSubmit, true);
  const before = singlePage.resultAnswers();
  assert.deepEqual(singlePage.activateOption(), { action: "none" });
  assert.deepEqual(singlePage.resultAnswers(), before);
}

const submission = new QuestionnaireState(questions);
assert.equal(submission.requestSubmission(), false);
submission.moveQuestion(2);
assert.equal(submission.requestSubmission(), false);
submission.moveQuestion(-2);
submission.activateOption();
submission.activateOption();
submission.moveQuestion(1);
submission.moveOption(1);
submission.activateOption();
assert.equal(submission.requestSubmission(), false);
submission.finishEditing("Custom delivery\nwith notes");
const beforeConfirmation = submission.resultAnswers();
const beforePosition = submission.optionIndex;
assert.equal(submission.confirmSubmission(), false);
assert.equal(submission.moveSubmissionOption(1), false);
assert.equal(submission.dismissSubmission(), false);
assert.equal(submission.requestSubmission(), true);
assert.equal(submission.confirmingSubmission, true);
assert.equal(submission.submissionOptionIndex, 0);
assert.equal(submission.canSubmit, false);
assert.equal(submission.requestSubmission(), false);
assert.equal(submission.requestCancellation(), false);
assert.equal(submission.moveOption(-1), false);
assert.equal(submission.moveQuestion(-1), false);
assert.deepEqual(submission.activateOption(), { action: "none" });
assert.equal(submission.confirmSubmission(), false);
assert.equal(submission.confirmingSubmission, false);
assert.equal(submission.optionIndex, beforePosition);
assert.deepEqual(submission.resultAnswers(), beforeConfirmation);
assert.equal(submission.requestSubmission(), true);
assert.equal(submission.moveSubmissionOption(-1), false);
assert.equal(submission.moveSubmissionOption(1), true);
assert.equal(submission.moveSubmissionOption(1), false);
assert.equal(submission.dismissSubmission(), true);
assert.equal(submission.submissionOptionIndex, 0);
assert.deepEqual(submission.resultAnswers(), beforeConfirmation);
assert.equal(submission.requestSubmission(), true);
submission.moveSubmissionOption(1);
assert.equal(submission.confirmSubmission(), true);
assert.equal(submission.confirmSubmission(), false);
assert.deepEqual(submission.resultAnswers(), beforeConfirmation);
submission.requestCancellation();
assert.equal(submission.requestSubmission(), false);
submission.dismissCancellation();

console.log("Questionnaire state transitions passed.");
