import { logger } from "../../utils/logger";

/**
 * Input data for sending an email notification
 */
export type SendEmailNotificationInput = {
  notificationId: string;
  to: string; // email address of the recipient
  subject: string; // subject of the email
  body: string; // body of the email
};

/**
 * Result of sending an email notification
 */
export type SendEmailNotificationResult = {
  status: "SENT" | "FAILED";
  failureReason?: string;
};

/**
 * Interface for a notification provider
 */
export interface NotificationProvider {
  sendEmail(
    input: SendEmailNotificationInput,
  ): Promise<SendEmailNotificationResult>;
}

/**
 * Mock notification provider for development and tests
 */
class MockNotificationProvider implements NotificationProvider {
  async sendEmail(
    input: SendEmailNotificationInput,
  ): Promise<SendEmailNotificationResult> {
    // Mock provider: nothing is sent. The recipient, subject and body are never logged, in any
    // environment; only the fact that a mock email was handled.
    logger.info("notification_mock_sent");

    // always return success
    return {
      status: "SENT",
    };
  }
}

/**
 * Creates a new mock notification provider
 */
export function createNotificationProvider(): NotificationProvider {
  return new MockNotificationProvider();
}

// create an instance of the notification provider
export const notificationProvider = createNotificationProvider();
