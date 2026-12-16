# Interactive questionnaire

The `ask_user_questions` tool presents related decisions one page at a time. Each question accepts one or several answers.

Every question requires:

- A stable identifier.
- A question type.
- Decision context.
- Options with consequences.
- A recommendation with reasoning.

A question can also include a short navigation header. Each option can identify itself as recommended.

## Controls

- Use Down or `j` to move to the next option. Use Up or `k` to move to the previous option.
- In fullscreen mode, use `Shift+Up` or `Shift+K` to scroll the transcript up one line.
- Use `Shift+Down` or `Shift+J` to scroll it down one line.
- Use Space or Enter to select an answer.
- Use Left and Right to move between questions.
- Use Escape outside the custom editor to open cancellation confirmation.
- On the final question, use Up or Down to select `Submit answers` below `Other`.
- Press Enter to open submission confirmation.
- Use `Ctrl+Enter` on the final question to open the same confirmation screen.

`Submit answers` is a separate action, not an answer option. It never appears in answer identifiers or selected options. Space does not activate this control.

Submission requires an answer to every question. An incomplete submission lists the unanswered question identifiers and keeps all selections and custom text.

A single-answer selection moves to the next question except on the final question. A multiple-answer selection stays on the current question.

Left and Right preserve selections and saved custom text across questions. A multiple-answer question can contain both selected options and custom text.

The same navigation and scroll keys work on the confirmation screens. Transcript scroll does not change the selected option.

Select `Other` to open the multiline custom editor. In the editor, `Shift+Up` and `Shift+Down` select text. The `j` and `k` keys type letters in either case.

Press Enter or `Shift+Enter` to add a newline. `Ctrl+J` also inserts a newline.

Press `Ctrl+Enter` or Escape to save the current answer and return to the question. Empty text removes the custom answer.

This saves only the current answer. It does not submit the questionnaire.

If modified Enter keys do not work through a remote connection, press Escape to save and close the custom editor. Select `Submit answers` with Down. Press Enter to open confirmation.

## Activation

After installation, start a new Pi session. If no browser handover or task is active, you can use `/reload` instead.

## Submission confirmation

Both submission methods require confirmation. Incomplete answers show the unanswered question identifiers instead of the confirmation screen.

`Return to questionnaire` is the default action. Enter returns to the same question and position without loss of selections or custom text.

Use Up or Down to select `Submit answers`. Press Enter to confirm submission explicitly.

Press Escape to return without submission.

`Ctrl+Enter` does not confirm submission inside this screen.

## Cancellation confirmation

Outside the editor, Escape opens a confirmation dialogue for cancellation.

`Return to questionnaire` is the default action. Enter selects it without loss of selections or custom text.

Use Up or Down to select `Discard questionnaire`. Press Enter to confirm cancellation explicitly.

Press Escape in the confirmation dialogue to return without data loss.

A cancelled tool result still contains every captured answer.

## Mouse support

The questionnaire uses keyboard controls only.
