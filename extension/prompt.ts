import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const CYCLE_KEY = "shift+tab";

/** A question with a list of answers, optionally followed by a text field. */
export interface Question<T> {
	title: string;
	// Shown under the title, wrapped to the width of the terminal.
	detail?: string;
	answers: { answer: T; label: string }[];
	hint: string;
	textField?: { placeholder: string; hint: string; getAnswer(text: string): T };
	// Returns the answer `CYCLE_KEY` picks. `text` is what the text field holds, or an empty string. The key does nothing
	// in a question without this.
	getCycleKeyAnswer?(text: string): T;
	// Picked by esc.
	cancelAnswer: T;
}

/**
 * Asks a question in pi's editor slot: digits pick an answer or move to the text field, arrows and enter select one.
 * Resolves undefined when `dismiss` fires.
 */
export function askInPi<T>(ctx: ExtensionContext, question: Question<T>, dismiss: AbortSignal): Promise<T | undefined> {
	if (ctx.mode !== "tui" || dismiss.aborted) {
		return new Promise(() => {}); // only the IDE can answer
	}
	const { title, detail, answers, hint, textField } = question;
	const rowCount = answers.length + (textField === undefined ? 0 : 1);
	return ctx.ui.custom<T | undefined>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			const input = new Input({
				prompt: `> ${rowCount}. `,
				placeholder: textField?.placeholder,
				placeholderStyle: (text) => theme.fg("dim", text),
			});
			const getText = () => input.getValue().trim();
			// The text field is the row after the last answer.
			const isTextFieldSelected = () => selected === answers.length;
			dismiss.addEventListener("abort", () => done(undefined), { once: true });
			const prompt: Component & Focusable = {
				// Set by pi's TUI.
				focused: false,
				render(width: number): string[] {
					// The cursor is drawn only while the text field is selected.
					input.focused = this.focused && isTextFieldSelected();
					const textFieldLines: string[] = [];
					if (textField !== undefined) {
						const unselectedLine = `  ${rowCount}. ${getText() === "" ? textField.placeholder : getText()}`;
						textFieldLines.push(...(isTextFieldSelected() ? input.render(width) : [unselectedLine]));
					}
					const lines = [
						theme.fg("accent", theme.bold(title)),
						...(detail === undefined ? [] : wrapTextWithAnsi(detail, width)),
						"",
						...answers.flatMap(({ label }, i) => {
							const isSelected = i === selected;
							const answerLines = wrapTextWithAnsi(`${isSelected ? ">" : " "} ${i + 1}. ${label}`, width);
							return isSelected ? answerLines.map((line) => theme.fg("accent", line)) : answerLines;
						}),
						...textFieldLines,
						"",
						theme.fg("dim", textField !== undefined && isTextFieldSelected() ? textField.hint : hint),
					];
					return lines.map((line) => truncateToWidth(line, width));
				},
				handleInput(data: string): void {
					// In the text field, digits, j and k are text.
					const isTyping = isTextFieldSelected();
					const digit = isTyping ? 0 : Number(data);
					if (matchesKey(data, CYCLE_KEY)) {
						if (question.getCycleKeyAnswer !== undefined) {
							done(question.getCycleKeyAnswer(getText()));
						}
					} else if (digit >= 1 && digit <= answers.length) {
						done(answers[digit - 1].answer);
					} else if (digit === rowCount) {
						selected = answers.length;
						tui.requestRender();
					} else if (keybindings.matches(data, "app.tools.expand")) {
						// The editor handles this key, but the prompt has replaced it.
						ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded());
					} else if (keybindings.matches(data, "tui.select.up") || (!isTyping && data === "k")) {
						selected = (selected + rowCount - 1) % rowCount;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.down") || (!isTyping && data === "j")) {
						selected = (selected + 1) % rowCount;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.confirm")) {
						if (textField === undefined || !isTyping) {
							done(answers[selected].answer);
						} else if (getText() !== "") {
							done(textField.getAnswer(getText()));
						}
					} else if (keybindings.matches(data, "tui.select.cancel")) {
						done(question.cancelAnswer);
					} else if (isTyping) {
						input.handleInput(data);
						tui.requestRender();
					}
				},
				invalidate() {},
			};
			return prompt;
		},
		{ blocked: { kind: "permission", message: title } },
	);
}
