import nodemailer from 'nodemailer';
import { expect, it } from 'vitest';

it('loads Nodemailer and sends mail through its local stream transport', async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });

  const { envelope, message } = await transport.sendMail({
    from: 'sender@example.test',
    to: 'recipient@example.test',
    subject: 'Nodemailer smoke test',
    text: 'Generated locally.',
  });

  expect(envelope).toEqual({ from: 'sender@example.test', to: ['recipient@example.test'] });
  expect(message.toString()).toContain('Subject: Nodemailer smoke test');
});
