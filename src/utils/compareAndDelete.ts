import redis from "../config/redis";

// atomic: deletes only while the key still holds the value the caller read or wrote
const SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

export async function compareAndDelete(key: string, value: string) {
    await redis.eval(SCRIPT, { keys: [key], arguments: [value] });
}
