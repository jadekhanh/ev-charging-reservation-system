import swaggerJsdoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";

/**
 * Sets up Swagger documentation for the API
 */
const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: "3.0.0",
    info: {
      title: "EV Charging Reservation API",
      version: "1.0.0",
      description:
        "REST API for EV charging reservations, sessions, and billing",
    },
    servers: [
      {
        url: "/",
      },
    ],
  },
  apis: ["./src/modules/**/*.routes.ts"],
});

export const swaggerDocs = swaggerUi.serve;
export const swaggerSetup = swaggerUi.setup(swaggerSpec);
