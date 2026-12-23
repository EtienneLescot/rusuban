import { canExecuteRootOperation } from "@rusuban/protocol";
import type { OsControlMode, TrustMode } from "./protocol-bridge.js";

export class TrustViolationError extends Error {
	readonly code = -32003;
	readonly trust: TrustMode;
	readonly action: string;

	constructor(trust: TrustMode, action: string, reason?: string) {
		super(
			reason ??
				`Refused privileged action "${action}": runner trust mode is "${trust}" (requires "dedicated-qa" or "ephemeral-vm").`,
		);
		this.name = "TrustViolationError";
		this.trust = trust;
		this.action = action;
	}
}

const PRIVILEGED_TRUST_MODES = new Set<TrustMode>(["dedicated-qa", "ephemeral-vm"]);

export function isRootControlAllowed(
	trust: TrustMode,
	osControl: OsControlMode = "root-daemon",
): boolean {
	return PRIVILEGED_TRUST_MODES.has(trust) && canExecuteRootOperation({ trust, osControl }).allowed;
}

export function assertRootControlAllowed(
	trust: TrustMode,
	action: string,
	osControl: OsControlMode = "root-daemon",
): void {
	const check = canExecuteRootOperation({ trust, osControl });
	if (!check.allowed) {
		throw new TrustViolationError(trust, action, `${action}: ${check.reason ?? "forbidden"}`);
	}
}
