import { createClient } from "redis";
import * as dotenv from "dotenv";

dotenv.config();

export const redisClient = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379",
});

redisClient.on("error", (err) => console.error("[Redis] Client Error", err));

redisClient.connect().catch(console.error);