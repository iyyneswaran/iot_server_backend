import mqtt, { MqttClient } from "mqtt";
import { Server as SocketIOServer } from "socket.io";
import { supabase } from "./lib/supabase";
import { redisClient } from "./lib/redis";

interface SensorData {
    temperature: number;
    humidity: number;
    moisture: number;
}

// In-memory latest state
export let latestData: SensorData | null = null;
const REDIS_QUEUE_KEY = "sensor_data_queue";

// Function to flush Redis queue to Supabase
async function flushBufferToSupabase() {
    if (!redisClient.isReady) return;

    try {
        const queueLen = await redisClient.lLen(REDIS_QUEUE_KEY);
        if (queueLen === 0) return;

        // Pop elements atomically up to 100
        const batchSize = Math.min(queueLen, 100);
        const batchLines = await redisClient.lPopCount(REDIS_QUEUE_KEY, batchSize);

        if (!batchLines || batchLines.length === 0) return;

        const payloadBatch = batchLines.map(line => JSON.parse(line));

        // Bulk insert
        const { error } = await supabase.from("sensor_data").insert(payloadBatch);

        if (error) {
            console.error("❌ Bulk insert to Supabase failed:", error.message);
            // Re-queue failed items (optional but good for resilience)
            // await redisClient.rPush(REDIS_QUEUE_KEY, batchLines);
        } else {
            console.log(`✅ Bulk inserted ${payloadBatch.length} records to DB`);
        }
    } catch (err: any) {
        console.error("❌ Flush error:", err.message);
    }
}

// Flush every 30 seconds
setInterval(flushBufferToSupabase, 30000);

export function startMqttSubscriber(io: SocketIOServer): MqttClient {
    const MQTT_BROKER_URL = process.env.MQTT_BROKER_URL;
    const MQTT_TOPIC = process.env.MQTT_TOPIC;

    if (!MQTT_BROKER_URL || !MQTT_TOPIC) {
        console.error("❌ Missing MQTT_BROKER_URL or MQTT_TOPIC in .env");
        process.exit(1);
    }

    // FIXED client ID — must be consistent so the broker tracks this session
    const clientId = "iot-server-muthu";

    const client = mqtt.connect(MQTT_BROKER_URL, {
        clientId,
        clean: true,              // Fresh subscription every connect (reliable on public brokers)
        reconnectPeriod: 3000,
        keepalive: 60,
        connectTimeout: 10000,
    });

    // Log connection state for debugging
    let messageCount = 0;

    client.on("connect", () => {
        console.log(`✅ MQTT connected (clientId: ${clientId})`);
        // QoS 0 to match ESP32's publish QoS
        client.subscribe(MQTT_TOPIC, { qos: 0 }, (err, granted) => {
            if (err) {
                console.error(`❌ Subscribe failed:`, err.message);
            } else {
                console.log(`📡 Subscribed to: ${MQTT_TOPIC} (QoS ${granted?.[0]?.qos})`);
            }
        });
    });

    client.on("reconnect", () => {
        console.log("🔄 Reconnecting to MQTT...");
    });

    client.on("error", (err) => {
        console.error("❌ MQTT error:", err.message);
    });

    client.on("offline", () => {
        console.log("⚠️ MQTT offline — will auto-reconnect");
    });

    client.on("close", () => {
        console.log("🔌 MQTT connection closed");
    });

    client.on("disconnect", () => {
        console.log("⛔ Broker sent disconnect");
    });

    client.on("message", (topic, message) => {
        try {
            const raw = message.toString();
            messageCount++;
            console.log(`📨 #${messageCount} [${topic}]: ${raw}`);

            const data = JSON.parse(raw);
            const { temperature, humidity, moisture } = data;

            // Validate
            if (
                typeof temperature !== "number" || temperature < -50 || temperature > 150 ||
                typeof humidity !== "number" || humidity < 0 || humidity > 100 ||
                typeof moisture !== "number" || moisture < 0 || moisture > 4095
            ) {
                console.error("❌ Invalid payload — skipping:", data);
                return;
            }

            const payload: SensorData = { temperature, humidity, moisture };

            // 1. Update in-memory state IMMEDIATELY
            latestData = payload;

            // 2. Emit to all frontend clients IMMEDIATELY
            io.emit("sensor-data", payload);
            console.log("⚡ Emitted via Socket.io");

            // 3. Store in Redis Queue (for background bulk insert)
            if (redisClient.isReady) {
                redisClient.rPush(REDIS_QUEUE_KEY, JSON.stringify(payload)).catch(err => {
                    console.error("❌ Failed to push to Redis queue:", err.message);
                });
            } else {
                // Fallback direct insert if Redis is down
                supabase.from("sensor_data").insert([payload]).then(({ error }) => {
                    if (error) console.error("❌ Direct DB insert failed:", error.message);
                });
            }

        } catch (err: any) {
            console.error("❌ Message processing error:", err.message);
        }
    });

    // Heartbeat: log connection status every 30s
    setInterval(() => {
        console.log(`💓 MQTT ${client.connected ? "connected" : "DISCONNECTED"} | Messages received: ${messageCount}`);
    }, 30000);

    return client;
}
