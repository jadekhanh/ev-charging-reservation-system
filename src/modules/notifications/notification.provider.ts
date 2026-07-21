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
    /**
     * Console log email details (notification id, to, subject, body) to the server console to mock the email being sent
     * Example:
     *
     * [notification:abc-123-def]
     * email to plushies@test.com
     * subject: Reservation confirmed
     * body: Your charging reservation has been confirmed.
     */
    console.log(
      `[notification:${input.notificationId}]\nemail to ${input.to}\nsubject: ${input.subject}\nbody: ${input.body}`,
    );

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
