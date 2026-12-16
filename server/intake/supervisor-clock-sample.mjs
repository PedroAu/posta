// Shared wire validation. A decoded sample is not a capability or a lease.
import {capturePlainData} from '../plain-data.mjs';
const unavailable = () => new Error("supervisor operation scope unavailable");
export function captureTrustedClock(input, bootId) {
      const keys = ["source", "bootId", "kernelState", "kernelStatus", "realtimeNs", "monotonicNs", "maxErrorNs", "lowerNs", "upperNs"];
      const data = capturePlainData(input,keys);
      if (Object.keys(data).length !== keys.length) throw unavailable();
      const numeric = ["realtimeNs", "monotonicNs", "maxErrorNs", "lowerNs", "upperNs"];
      if (data.source !== "linux-adjtimex" || data.bootId !== bootId ||
          !Number.isInteger(data.kernelState) || data.kernelState < 0 || data.kernelState > 4 ||
          !Number.isSafeInteger(data.kernelStatus) || data.kernelStatus < 0 || data.kernelStatus > 0x7fffffff ||
          (data.kernelStatus & (0x40 | 0x1000)) ||
          numeric.some((key) => typeof data[key] !== "string" || !/^(0|[1-9][0-9]{0,24})$/.test(data[key]))) throw unavailable();
      const real = BigInt(data.realtimeNs), error = BigInt(data.maxErrorNs);
      if (BigInt(data.lowerNs) <= 0n || BigInt(data.lowerNs) !== real - error || BigInt(data.upperNs) !== real + error) throw unavailable();
      return Object.freeze(data);
}
