// This query returns the authenticated database row; callers must project
// public fields and keep the token and password hash out of logs and replies.
export const SESSION_USER_SQL =
	"SELECT users.*,tenants.demo,tenants.name AS workspace,tenants.settings FROM sessions JOIN users ON users.id=sessions.user JOIN tenants ON tenants.id=users.tenant WHERE sessions.token=? AND sessions.expires>?";
export function findSessionUser(db, token, now) {
	// Older stored sessions may not use today's 64-hex format. Reject absent,
	// whitespace and control-bearing values without invalidating those sessions.
	if (
		typeof token !== "string" ||
		!token ||
		Array.from(token).some(
			(char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127,
		)
	)
		return undefined;
	return db.prepare(SESSION_USER_SQL).get(token, now);
}

export function publicSessionUser(user) {
	return user
		? Object.freeze({
				id: user.id,
				name: user.name,
				email: user.email,
				tenant: user.tenant,
				demo: !!user.demo,
				workspace: user.workspace,
			})
		: null;
}
