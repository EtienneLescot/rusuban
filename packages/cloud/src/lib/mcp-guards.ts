import {
	assertMcpResourceAccess,
	assertMcpToolAccess,
	Fr091ViolationError,
	isForbiddenFr091Tool,
	McpAccessDeniedError,
} from "./project-helpers.js";

export const FR091_SAFE_CARD_NOTE =
	"FR-091: Pending human decision card created. Only an authenticated owner in the Web Dashboard or CLI may approve, reject, or grant a waiver.";

export {
	assertMcpResourceAccess,
	assertMcpToolAccess,
	Fr091ViolationError,
	isForbiddenFr091Tool,
	McpAccessDeniedError,
};
