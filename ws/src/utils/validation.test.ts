import { ActionMessageActionType, MessageType } from '@filedrop/types';

import { isActionMessageModel, isTransferMessageModel } from './validation.js';

const targetId = 'a'.repeat(64);

describe('resume protocol validation', () => {
  it('accepts a resume action with the received byte offset', () => {
    expect(
      isActionMessageModel({
        type: MessageType.ACTION,
        transferId: 'transfer-session-id',
        targetId,
        action: ActionMessageActionType.RESUME,
        offset: 7_077_888,
      }),
    ).toBe(true);
  });

  it('accepts transfer metadata used to reconcile a repeated selection', () => {
    expect(
      isTransferMessageModel({
        type: MessageType.TRANSFER,
        transferId: 'transfer-session-id',
        targetId,
        fileName: 'sample-10mb.bin',
        fileSize: 10_000_000,
        fileType: 'application/octet-stream',
        resumeKey: 'tr_0123456789abc',
        lastModified: 1_700_000_000_000,
      }),
    ).toBe(true);
  });

  it('rejects an invalid resume offset', () => {
    expect(
      isActionMessageModel({
        type: MessageType.ACTION,
        transferId: 'transfer-session-id',
        targetId,
        action: ActionMessageActionType.RESUME,
        offset: -1,
      }),
    ).toBe(false);
  });
});
