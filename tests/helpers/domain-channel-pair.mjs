import {
	createOperationalDomainChannelFixture,
	encodeOperationalDomainFrame,
	decodeOperationalDomainFrame,
} from "../../server/intake/operational-domain-channel.mjs";

export function domainChannelPair() {
	let closed = false;
	const queue = () => ({ values: [], waiting: [] });
	const incoming = queue(),
		outgoing = queue();
	const close = () => {
		closed = true;
		for (const side of [incoming, outgoing])
			for (const waiter of side.waiting.splice(0))
				waiter.reject(new Error("channel closed"));
	};
	const side = (role, read, write) =>
		createOperationalDomainChannelFixture({
			role,
			close,
			async read() {
				if (closed) throw new Error("channel closed");
				if (read.values.length) return read.values.shift();
				return new Promise((resolve, reject) =>
					read.waiting.push({ resolve, reject }),
				);
			},
			async write(value, maximum) {
				if (closed) throw new Error("channel closed");
				const captured = decodeOperationalDomainFrame(
					encodeOperationalDomainFrame(value, maximum),
					maximum,
				);
				const pending = write.waiting.shift();
				if (pending) pending.resolve(captured);
				else write.values.push(captured);
			},
		});
	return {
		application: side("application", outgoing, incoming),
		coordinator: side("coordinator", incoming, outgoing),
		close,
	};
}
