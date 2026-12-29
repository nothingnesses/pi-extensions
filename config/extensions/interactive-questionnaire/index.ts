import { copyToClipboard, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  Editor,
  type EditorTheme,
  getKeybindings,
  Key,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { selectionEditor } from "../prompt-selection/editor.mjs";
import { QuestionnaireState } from "./state.ts";

interface QuestionOption {
  id: string;
  label: string;
  description: string;
  recommended?: boolean;
}

interface Question {
  id: string;
  type: "single" | "multiple";
  header?: string;
  prompt: string;
  description: string;
  recommendation: string;
  options: QuestionOption[];
}

interface QuestionnaireAnswer {
  questionId: string;
  selectedOptionIds: string[];
  selectedOptions: Array<{ id: string; label: string }>;
  customText?: string;
}

interface QuestionnaireResult {
  questions: Question[];
  answers: QuestionnaireAnswer[];
  cancelled: boolean;
}

const OptionSchema = Type.Object({
  id: Type.String({ minLength: 1, description: "Stable option identifier returned with the answer." }),
  label: Type.String({ minLength: 1, description: "Short display label. Do not add a recommendation suffix." }),
  description: Type.String({ minLength: 1, description: "Required trade-offs or consequences of this option." }),
  recommended: Type.Optional(Type.Boolean({ description: "Set true for each recommended option." })),
});

const QuestionSchema = Type.Object({
  id: Type.String({ minLength: 1, description: "Stable question identifier returned with the answer." }),
  type: StringEnum(["single", "multiple"] as const, { description: "Whether the user can select one or several answers." }),
  header: Type.Optional(Type.String({ description: "Short topic label for navigation." })),
  prompt: Type.String({ minLength: 1, description: "Question shown to the user." }),
  description: Type.String({ minLength: 1, description: "Required context needed to make the decision." }),
  recommendation: Type.String({ minLength: 1, description: "Required recommendation and reasoning, judged against applicable project principles." }),
  options: Type.Array(OptionSchema, { minItems: 1, description: "Valid predefined answers with consequences." }),
});

const QuestionnaireParams = Type.Object({
  questions: Type.Array(QuestionSchema, { minItems: 1, description: "Related questions, shown one page at a time." }),
});

function validateQuestions(questions: Question[]) {
  const questionIds = new Set<string>();
  for (const question of questions) {
    if (!question.id.trim()) throw new Error("Each question must have a non-empty id.");
    if (!question.prompt.trim()) throw new Error(`Question ${question.id} must have a prompt.`);
    if (!question.description?.trim()) throw new Error(`Question ${question.id} must include decision context.`);
    if (!question.recommendation?.trim()) throw new Error(`Question ${question.id} must include a recommendation with reasoning.`);
    if (questionIds.has(question.id)) throw new Error(`Duplicate question id: ${question.id}`);
    questionIds.add(question.id);
    const optionIds = new Set<string>();
    for (const option of question.options) {
      if (!option.id.trim()) throw new Error(`Each option in ${question.id} must have a non-empty id.`);
      if (!option.label.trim()) throw new Error(`Option ${option.id} in ${question.id} must have a label.`);
      if (!option.description?.trim()) throw new Error(`Option ${option.id} in ${question.id} must describe its consequences.`);
      if (optionIds.has(option.id)) throw new Error(`Duplicate option id in ${question.id}: ${option.id}`);
      optionIds.add(option.id);
    }
  }
}

class AnswerEditorBase extends Editor {
  readonly keybindings = getKeybindings();
}

class QuestionnaireComponent implements Component, Focusable {
  private readonly editor: Editor;
  private readonly scrollTranscript?: (lines: number) => void;
  private cachedWidth?: number;
  private cachedLines?: string[];
  private message?: string;
  private _focused = false;

  constructor(
    private readonly state: QuestionnaireState,
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly finish: (result: QuestionnaireResult) => void,
  ) {
    const editorTheme: EditorTheme = {
      borderColor: (text) => theme.fg("accent", text),
      selectList: {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
    };
    if ("scrollBy" in tui && typeof tui.scrollBy === "function") this.scrollTranscript = tui.scrollBy.bind(tui);
    const AnswerEditor = selectionEditor(AnswerEditorBase, matchesKey, copyToClipboard, (error: Error) => {
      this.message = `Copy failed: ${error.message}`;
      this.refresh();
    });
    this.editor = new AnswerEditor(tui, editorTheme);
    this.editor.onChange = () => this.refresh();
    this.editor.disableSubmit = true;
  }

  get focused() {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.editor.focused = value && this.state.editing;
  }

  private refresh() {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.editor.focused = this._focused && this.state.editing;
    this.tui.requestRender();
  }

  private complete(cancelled: boolean) {
    this.finish({
      questions: this.state.questions,
      answers: this.state.resultAnswers(),
      cancelled,
    });
  }

  private submitAnswers() {
    if (this.state.canSubmit) this.state.requestSubmission();
    else if (!this.state.isFinalQuestion) this.message = "Submission is available only on the final question.";
    else this.message = `Answer these questions before submission: ${this.state.missingQuestionIds.join(", ")}.`;
    this.refresh();
  }

  private saveCustomAnswer() {
    this.state.finishEditing(this.editor.getExpandedText());
    this.message = undefined;
    this.refresh();
  }

  handleInput(data: string) {
    const submit = matchesKey(data, "ctrl+enter") || matchesKey(data, "ctrl+s");
    if (this.state.editing) {
      if (submit || matchesKey(data, Key.escape)) {
        this.saveCustomAnswer();
        return;
      }
      const newline = matchesKey(data, Key.enter) || matchesKey(data, "shift+enter") || matchesKey(data, "ctrl+j");
      this.editor.handleInput(newline ? "\n" : data);
      this.refresh();
      return;
    }

    if (matchesKey(data, "shift+up") || matchesKey(data, "shift+k")) {
      this.scrollTranscript?.(-1);
      return;
    }
    if (matchesKey(data, "shift+down") || matchesKey(data, "shift+j")) {
      this.scrollTranscript?.(1);
      return;
    }
    const up = matchesKey(data, Key.up) || matchesKey(data, "k");
    const down = matchesKey(data, Key.down) || matchesKey(data, "j");
    if (this.state.confirmingCancellation || this.state.confirmingSubmission) {
      const submitting = this.state.confirmingSubmission;
      this.message = undefined;
      if (matchesKey(data, Key.escape)) {
        if (submitting) this.state.dismissSubmission();
        else this.state.dismissCancellation();
        this.refresh();
        return;
      }
      if (up || matchesKey(data, Key.left)) {
        if (submitting) this.state.moveSubmissionOption(-1);
        else this.state.moveCancellationOption(-1);
        this.refresh();
        return;
      }
      if (down || matchesKey(data, Key.right)) {
        if (submitting) this.state.moveSubmissionOption(1);
        else this.state.moveCancellationOption(1);
        this.refresh();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        const confirmed = submitting ? this.state.confirmSubmission() : this.state.confirmCancellation();
        if (confirmed) this.complete(!submitting);
        else this.refresh();
      }
      return;
    }

    this.message = undefined;
    if (matchesKey(data, Key.escape)) {
      this.state.requestCancellation();
      this.refresh();
      return;
    }
    if (submit) {
      this.submitAnswers();
      return;
    }
    if (matchesKey(data, Key.left)) {
      this.state.moveQuestion(-1);
      this.refresh();
      return;
    }
    if (matchesKey(data, Key.right)) {
      this.state.moveQuestion(1);
      this.refresh();
      return;
    }
    if (up) {
      this.state.moveOption(-1);
      this.refresh();
      return;
    }
    if (down) {
      this.state.moveOption(1);
      this.refresh();
      return;
    }
    if (matchesKey(data, Key.enter) && this.state.submitFocused) {
      this.submitAnswers();
      return;
    }
    if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      const result = this.state.activateOption();
      if (result.action === "edit") this.editor.setText(result.initialText);
      this.refresh();
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    const renderWidth = Math.max(1, width);
    const lines: string[] = [];
    const question = this.state.currentQuestion as Question;
    const answer = this.state.currentAnswer;

    const addWrapped = (prefix: string, text: string) => {
      const prefixWidth = visibleWidth(prefix);
      if (prefixWidth >= renderWidth) {
        lines.push(...wrapTextWithAnsi(prefix + text, renderWidth));
        return;
      }
      const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
      const continuation = " ".repeat(prefixWidth);
      wrapped.forEach((line, index) => lines.push(`${index === 0 ? prefix : continuation}${line}`));
    };

    const scrollHint = this.scrollTranscript ? " | Shift+Up/Down or K/J scroll one line" : "";
    if (this.state.confirmingCancellation || this.state.confirmingSubmission) {
      const submitting = this.state.confirmingSubmission;
      const optionIndex = submitting ? this.state.submissionOptionIndex : this.state.cancellationOptionIndex;
      lines.push(this.theme.fg("accent", "-".repeat(renderWidth)));
      addWrapped(" ", this.theme.fg("warning", this.theme.bold(submitting ? "Submit these answers?" : "Discard this questionnaire?")));
      lines.push("");
      addWrapped(" ", this.theme.fg("text", "Return is selected by default. It keeps all selections and custom text."));
      addWrapped(" ", this.theme.fg("muted", submitting
        ? "Submit sends all answers and closes the questionnaire."
        : "Discard stops the questionnaire. Captured answers will still be returned."));
      lines.push("");
      ["Return to questionnaire", submitting ? "Submit answers" : "Discard questionnaire"].forEach((label, index) => {
        const selected = index === optionIndex;
        const pointer = selected ? ">" : " ";
        const control = selected ? "(*)" : "( )";
        addWrapped(`${pointer} `, this.theme.fg(index === 1 && !submitting ? "error" : selected ? "accent" : "text", `${control} ${label}`));
      });
      lines.push("");
      addWrapped(" ", this.theme.fg("dim", `Up/Down or k/j choose | Enter confirm | Esc return${scrollHint}`));
      lines.push(this.theme.fg("accent", "-".repeat(renderWidth)));
      this.cachedWidth = width;
      this.cachedLines = lines.map((line) => truncateToWidth(line, renderWidth, ""));
      return this.cachedLines;
    }

    lines.push(this.theme.fg("accent", "-".repeat(renderWidth)));
    const typeLabel = question.type === "single" ? "single answer" : "multiple answers";
    const header = question.header ? `: ${question.header}` : "";
    addWrapped(" ", this.theme.fg("accent", this.theme.bold(`Question ${this.state.currentIndex + 1} of ${this.state.questions.length} [${question.id}]${header}`)));
    addWrapped(" ", this.theme.fg("muted", `Type: ${typeLabel}`));

    const progress = this.state.questions.map((candidate: Question, index: number) => {
      const marker = this.state.isAnswered(candidate.id) ? "[x]" : "[ ]";
      const label = candidate.header ?? candidate.id;
      return `${index === this.state.currentIndex ? ">" : " "}${marker} ${index + 1}:${label}`;
    }).join("  ");
    addWrapped(" ", this.theme.fg("dim", progress));
    lines.push("");
    addWrapped(" ", this.theme.fg("text", question.prompt));
    if (question.description) addWrapped(" ", this.theme.fg("muted", question.description));
    if (question.recommendation) addWrapped(" ", this.theme.fg("accent", `Recommendation: ${question.recommendation}`));
    lines.push("");

    question.options.forEach((option, index) => {
      const hovered = index === this.state.optionIndex;
      const selected = this.state.isOptionSelected(question.id, option.id);
      const control = question.type === "single" ? `(${selected ? "*" : " "})` : `[${selected ? "x" : " "}]`;
      const pointer = hovered ? ">" : " ";
      const recommendation = option.recommended && !option.label.includes("(Recommended)") ? " (Recommended)" : "";
      const label = `${control} ${option.label}${recommendation}`;
      addWrapped(`${pointer} `, this.theme.fg(hovered ? "accent" : "text", label));
      if (option.description) addWrapped("    ", this.theme.fg("muted", option.description));
    });

    const otherIndex = question.options.length;
    const otherHovered = this.state.optionIndex === otherIndex;
    const customSelected = Boolean(answer?.customText);
    const otherControl = question.type === "single" ? `(${customSelected ? "*" : " "})` : `[${customSelected ? "x" : " "}]`;
    addWrapped(`${otherHovered ? ">" : " "} `, this.theme.fg(otherHovered ? "accent" : "text", `${otherControl} Other, write my own answer`));
    if (answer?.customText && !this.state.editing) addWrapped("    ", this.theme.fg("muted", answer.customText));

    if (this.state.editing) {
      lines.push("");
      addWrapped(" ", this.theme.fg("accent", "Custom answer:"));
      for (const line of this.editor.render(Math.max(1, renderWidth - 2))) lines.push(`  ${line}`);
    }

    if (this.state.isFinalQuestion && !this.state.editing) {
      lines.push("");
      const hovered = this.state.submitFocused;
      addWrapped(`${hovered ? ">" : " "} `, this.theme.fg(hovered ? "accent" : "text", this.theme.bold("Submit answers")));
    }

    if (this.message) {
      lines.push("");
      addWrapped(" ", this.theme.fg("warning", this.message));
    }
    lines.push("");
    if (this.state.editing) {
      addWrapped(" ", this.theme.fg("dim", "Enter or Shift+Enter newline | Ctrl+Enter, Ctrl+S or Esc save answer"));
    } else {
      addWrapped(" ", this.theme.fg("dim", `Up/Down or k/j move | Space select | Left/Right questions | Esc review cancellation${scrollHint}`));
      if (this.state.isFinalQuestion) addWrapped(" ", this.theme.fg("dim", "Select Submit answers with Up/Down, then Enter | Ctrl+Enter or Ctrl+S review submission"));
    }
    lines.push(this.theme.fg("accent", "-".repeat(renderWidth)));

    this.cachedWidth = width;
    this.cachedLines = lines.map((line) => truncateToWidth(line, renderWidth, ""));
    return this.cachedLines;
  }

  invalidate() {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.editor.invalidate();
  }
}

function answerText(answer: QuestionnaireAnswer) {
  const parts: string[] = [];
  if (answer.selectedOptions.length > 0) {
    parts.push(`selected ${answer.selectedOptions.map((option) => `${option.id} (${option.label})`).join(", ")}`);
  }
  if (answer.customText) parts.push(`wrote ${JSON.stringify(answer.customText)}`);
  return `${answer.questionId}: ${parts.join("; ")}`;
}

export default function interactiveQuestionnaire(pi: ExtensionAPI) {
  pi.registerTool({
    name: "ask_user_questions",
    label: "Ask User Questions",
    description: "Present one or more related decision questions in an interactive questionnaire. Each question requires context, option consequences, and a recommendation with reasoning.",
    promptSnippet: "Present structured decision questions for interactive user selection",
    promptGuidelines: [
      "Use ask_user_questions for genuine open decisions instead of a prose request for a typed choice.",
      "Pass all related questions to ask_user_questions in one call, with stable question and option identifiers.",
      "For each decision, include context, viable options, their consequences, and a recommendation with reasoning against applicable project principles.",
      "Mark recommended options with recommended: true and do not add a recommendation suffix to their labels.",
      "Do not use ask_user_questions for purely factual questions.",
    ],
    parameters: QuestionnaireParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const questions = params.questions as Question[];
      validateQuestions(questions);
      if (ctx.mode !== "tui") {
        return {
          content: [{ type: "text", text: "Interactive questions require Pi TUI mode." }],
          details: { questions, answers: [], cancelled: true } as QuestionnaireResult,
        };
      }
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "User cancelled the questionnaire." }],
          details: { questions, answers: [], cancelled: true } as QuestionnaireResult,
        };
      }

      const state = new QuestionnaireState(questions);
      const result = await ctx.ui.custom<QuestionnaireResult>((tui, theme, _keybindings, done) => {
        let completed = false;
        const finish = (value: QuestionnaireResult) => {
          if (completed) return;
          completed = true;
          signal?.removeEventListener("abort", cancel);
          done(value);
        };
        const cancel = () => finish({ questions, answers: state.resultAnswers(), cancelled: true });
        signal?.addEventListener("abort", cancel, { once: true });
        const component = new QuestionnaireComponent(state, tui, theme, finish);
        return Object.assign(component, {
          dispose: () => signal?.removeEventListener("abort", cancel),
        });
      });

      if (result.cancelled) {
        return {
          content: [{ type: "text", text: "User cancelled the questionnaire." }],
          details: result,
        };
      }
      return {
        content: [{ type: "text", text: result.answers.map(answerText).join("\n") }],
        details: result,
      };
    },
    renderCall(args, theme) {
      const count = Array.isArray(args.questions) ? args.questions.length : 0;
      return new Text(theme.fg("toolTitle", theme.bold(`ask_user_questions ${count} question${count === 1 ? "" : "s"}`)), 0, 0);
    },
    renderResult(result, _options, theme) {
      const details = result.details as QuestionnaireResult | undefined;
      if (!details) {
        const content = result.content[0];
        return new Text(content?.type === "text" ? content.text : "", 0, 0);
      }
      if (details.cancelled) return new Text(theme.fg("warning", "Questionnaire cancelled"), 0, 0);
      return new Text(details.answers.map((answer) => theme.fg("success", answerText(answer))).join("\n"), 0, 0);
    },
  });
}
