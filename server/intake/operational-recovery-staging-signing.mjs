// Internal domain-separated signing identities for the closed recovery staging
// package. Journal HMAC material is never used directly as an Ed25519 seed.
import {
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
} from "node:crypto";

const unavailable = () =>
	new Error("operational recovery staging signing unavailable");
const hash = /^[a-f0-9]{64}$/;
const purposes = new Set(["main", "spool"]);
const verificationKey = /^[A-Za-z0-9_-]{59}$/;

export function deriveOperationalRecoveryStagingSigningIdentity(
	material,
	purpose,
) {
	let seed;
	try {
		if (
			!Buffer.isBuffer(material) ||
			material.length !== 32 ||
			!purposes.has(purpose)
		)
			throw unavailable();
		seed = createHmac("sha256", material)
			.update(
				`posta/operational-recovery-staging-link/${purpose}/ed25519-seed/v2`,
			)
			.digest();
		const privateKey = createPrivateKey({
			key: Buffer.concat([
				Buffer.from("302e020100300506032b657004220420", "hex"),
				seed,
			]),
			format: "der",
			type: "pkcs8",
		});
		const publicKey = createPublicKey(privateKey)
			.export({ format: "der", type: "spki" })
			.toString("base64url");
		if (!verificationKey.test(publicKey)) throw unavailable();
		return Object.freeze({ privateKey, publicKey });
	} catch {
		throw unavailable();
	} finally {
		if (seed) seed.fill(0);
	}
}

export function operationalRecoveryStagingVerificationBindingDigest({
	journalSealBindingSha256,
	mainVerificationKey,
	spoolVerificationKey,
}) {
	try {
		if (
			!hash.test(journalSealBindingSha256 ?? "") ||
			!verificationKey.test(mainVerificationKey ?? "") ||
			!verificationKey.test(spoolVerificationKey ?? "") ||
			mainVerificationKey === spoolVerificationKey
		)
			throw unavailable();
		return createHash("sha256")
			.update(
				Buffer.from(
					JSON.stringify([
						"posta/operational-recovery-staging-verification-binding/v2",
						journalSealBindingSha256,
						mainVerificationKey,
						spoolVerificationKey,
					]),
				),
			)
			.digest("hex");
	} catch {
		throw unavailable();
	}
}
