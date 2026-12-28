import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Channels of `pi.events`. A handler must set its fields before its first `await`, because the sender reads them as soon as
// `emit` returns.

// The edit review extension sends these, and the modes extension handles them.
export const REVIEW_NEEDED_EVENT = "edit-review:is-needed";
export const SET_REVIEW_EVENT = "edit-review:set";

// The modes extension sends this, and the edit review extension handles it.
export const REVIEW_RUNNING_EVENT = "edit-review:is-running";

/** The name of a pi tool that changes files. */
export type EditToolName = "edit" | "write";

/** Sent before a change is written, to find out whether the user has to review it. */
export interface ReviewNeededEvent {
	// The tool that makes the change.
	toolName: EditToolName;
	// Absolute path of the file.
	filePath: string;
	// Set by the handler.
	isNeeded?: boolean;
}

/** Sent when an edit needs the user's answer, to find out whether edit review will ask for it. */
export interface ReviewRunningEvent {
	// Set by the handler.
	isRunning: boolean;
}

/** Sent when the user turns the review of edits on or off. */
export interface SetReviewEvent {
	isOn: boolean;
	ctx: ExtensionContext;
	// Set by the handler after it has switched to manual or auto mode.
	isHandled: boolean;
}
