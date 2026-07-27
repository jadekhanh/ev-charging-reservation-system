/**
 * Starts backend server and connects Redis
 */
import app from "./app";
import { env } from "./config/env";
import { connectRedis } from "./config/redis";
import { startNoShowScheduler } from "./jobs/noShowScheduler";

// load PORT
const PORT = env.PORT;

/**
 * Server startup function
 */
async function startServer() {
  try {
    // connect Redis before server starts
    await connectRedis();

    // start background no-show processing
    startNoShowScheduler();

    // Express app starts listening to PORT
    app.listen(PORT, () => {
      console.log(`Server running on ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    // immediately exit with failure
    process.exit(1);
  }
}

startServer();
