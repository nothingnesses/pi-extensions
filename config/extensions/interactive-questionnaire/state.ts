export interface StateOption {
  id: string;
  label: string;
  description: string;
  recommended?: boolean;
}

export interface StateQuestion {
  id: string;
  type: "single" | "multiple";
  header?: string;
  prompt: string;
  description: string;
  recommendation: string;
  options: StateOption[];
}

export interface StateAnswer {
  questionId: string;
  selectedOptionIds: string[];
  selectedOptions: Array<{ id: string; label: string }>;
  customText?: string;
}

interface StoredAnswer {
  questionId: string;
  selectedOptionIds: string[];
  customText?: string;
}

export class QuestionnaireState {
  readonly questions: StateQuestion[];
  currentIndex = 0;
  readonly optionIndexes: Map<string, number>;
  readonly answers = new Map<string, StoredAnswer>();
  editing = false;
  confirmingCancellation = false;
  cancellationOptionIndex = 0;
  confirmingSubmission = false;
  submissionOptionIndex = 0;

  constructor(questions: StateQuestion[]) {
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new Error("At least one question is required.");
    }
    this.questions = questions;
    this.optionIndexes = new Map(questions.map((question) => [question.id, 0]));
  }

  get currentQuestion(): StateQuestion {
    return this.questions[this.currentIndex];
  }

  get optionIndex(): number {
    return this.optionIndexes.get(this.currentQuestion.id) ?? 0;
  }

  get isFinalQuestion(): boolean {
    return this.currentIndex === this.questions.length - 1;
  }

  get submitFocused(): boolean {
    return this.isFinalQuestion && this.optionIndex === this.currentQuestion.options.length + 1;
  }

  get currentAnswer(): StoredAnswer | undefined {
    return this.answers.get(this.currentQuestion.id);
  }

  moveOption(delta: number): boolean {
    if (this.editing || this.confirmingCancellation || this.confirmingSubmission) return false;
    const maximum = this.currentQuestion.options.length + (this.isFinalQuestion ? 1 : 0);
    const next = Math.max(0, Math.min(maximum, this.optionIndex + delta));
    if (next === this.optionIndex) return false;
    this.optionIndexes.set(this.currentQuestion.id, next);
    return true;
  }

  moveQuestion(delta: number): boolean {
    if (this.editing || this.confirmingCancellation || this.confirmingSubmission) return false;
    const next = Math.max(0, Math.min(this.questions.length - 1, this.currentIndex + delta));
    if (next === this.currentIndex) return false;
    this.currentIndex = next;
    return true;
  }

  activateOption():
    | { action: "none" }
    | { action: "edit"; initialText: string }
    | { action: "selected"; advanced: boolean } {
    if (this.editing || this.confirmingCancellation || this.confirmingSubmission || this.submitFocused) return { action: "none" };
    const question = this.currentQuestion;
    if (this.optionIndex === question.options.length) {
      this.editing = true;
      return { action: "edit", initialText: this.currentAnswer?.customText ?? "" };
    }

    const option = question.options[this.optionIndex];
    if (question.type === "single") {
      this.answers.set(question.id, {
        questionId: question.id,
        selectedOptionIds: [option.id],
      });
      if (!this.isFinalQuestion) {
        this.currentIndex++;
        return { action: "selected", advanced: true };
      }
      return { action: "selected", advanced: false };
    }

    const previous = this.answers.get(question.id) ?? {
      questionId: question.id,
      selectedOptionIds: [],
    };
    const selected = new Set(previous.selectedOptionIds);
    if (selected.has(option.id)) selected.delete(option.id);
    else selected.add(option.id);
    const answer: StoredAnswer = {
      questionId: question.id,
      selectedOptionIds: question.options.filter((candidate) => selected.has(candidate.id)).map((candidate) => candidate.id),
      ...(previous.customText ? { customText: previous.customText } : {}),
    };
    if (answer.selectedOptionIds.length === 0 && !answer.customText) this.answers.delete(question.id);
    else this.answers.set(question.id, answer);
    return { action: "selected", advanced: false };
  }

  finishEditing(text: string): boolean {
    if (!this.editing) return false;
    const question = this.currentQuestion;
    const trimmed = text.trim();
    const previous = this.answers.get(question.id) ?? {
      questionId: question.id,
      selectedOptionIds: [],
    };
    if (trimmed) {
      this.answers.set(question.id, {
        questionId: question.id,
        selectedOptionIds: question.type === "single" ? [] : previous.selectedOptionIds,
        customText: trimmed,
      });
    } else if (previous.customText) {
      const answer: StoredAnswer = {
        questionId: question.id,
        selectedOptionIds: previous.selectedOptionIds,
      };
      if (answer.selectedOptionIds.length === 0) this.answers.delete(question.id);
      else this.answers.set(question.id, answer);
    }
    this.editing = false;
    return true;
  }

  requestSubmission(): boolean {
    if (!this.canSubmit) return false;
    this.confirmingSubmission = true;
    this.submissionOptionIndex = 0;
    return true;
  }

  moveSubmissionOption(delta: number): boolean {
    if (!this.confirmingSubmission) return false;
    const next = Math.max(0, Math.min(1, this.submissionOptionIndex + delta));
    if (next === this.submissionOptionIndex) return false;
    this.submissionOptionIndex = next;
    return true;
  }

  dismissSubmission(): boolean {
    if (!this.confirmingSubmission) return false;
    this.confirmingSubmission = false;
    this.submissionOptionIndex = 0;
    return true;
  }

  confirmSubmission(): boolean {
    const confirmed = this.confirmingSubmission && this.submissionOptionIndex === 1;
    this.dismissSubmission();
    return confirmed && this.canSubmit;
  }

  requestCancellation(): boolean {
    if (this.editing || this.confirmingCancellation || this.confirmingSubmission) return false;
    this.confirmingCancellation = true;
    this.cancellationOptionIndex = 0;
    return true;
  }

  moveCancellationOption(delta: number): boolean {
    if (!this.confirmingCancellation) return false;
    const next = Math.max(0, Math.min(1, this.cancellationOptionIndex + delta));
    if (next === this.cancellationOptionIndex) return false;
    this.cancellationOptionIndex = next;
    return true;
  }

  dismissCancellation(): boolean {
    if (!this.confirmingCancellation) return false;
    this.confirmingCancellation = false;
    this.cancellationOptionIndex = 0;
    return true;
  }

  confirmCancellation(): boolean {
    if (!this.confirmingCancellation || this.cancellationOptionIndex === 0) {
      this.dismissCancellation();
      return false;
    }
    return true;
  }

  isOptionSelected(questionId: string, optionId: string): boolean {
    return this.answers.get(questionId)?.selectedOptionIds.includes(optionId) ?? false;
  }

  isAnswered(questionId: string): boolean {
    const answer = this.answers.get(questionId);
    return Boolean(answer && (answer.selectedOptionIds.length > 0 || answer.customText));
  }

  get missingQuestionIds(): string[] {
    return this.questions.filter((question) => !this.isAnswered(question.id)).map((question) => question.id);
  }

  get canSubmit(): boolean {
    return !this.editing && !this.confirmingCancellation && !this.confirmingSubmission && this.isFinalQuestion && this.missingQuestionIds.length === 0;
  }

  resultAnswers(): StateAnswer[] {
    return this.questions.flatMap((question) => {
      const answer = this.answers.get(question.id);
      if (!answer) return [];
      return [{
        questionId: question.id,
        selectedOptionIds: [...answer.selectedOptionIds],
        selectedOptions: question.options
          .filter((option) => answer.selectedOptionIds.includes(option.id))
          .map((option) => ({ id: option.id, label: option.label })),
        ...(answer.customText ? { customText: answer.customText } : {}),
      }];
    });
  }
}
