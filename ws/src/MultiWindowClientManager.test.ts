import {
  ActionMessageActionType,
  type ActionMessageModel,
  type ChatMessageModel,
  DeviceType,
  type InitializeMessageModel,
  type MessageModel,
  MessageType,
  type NetworkMessageModel,
  type NetworkNameMessageModel,
  type TransferMessageModel,
} from '@filedrop/types';
import { describe, expect, it, vi } from 'vitest';

import { ClientManager } from './ClientManager.js';
import type { Client } from './types/Client.js';

vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config.js')>();

  return {
    ...actual,
    maxNetworkClients: 2,
    requireCrypto: false,
  };
});

const room = 'OPS';

class RecordingClient implements Client {
  readonly firstSeen = new Date();
  lastSeen = new Date();
  clientName: string;
  remoteAddress: string;
  networkName?: string;
  deviceType?: DeviceType = DeviceType.DESKTOP;
  initialized = false;
  secret?: string;
  clientId?: string;
  publicKey?: string;
  readyState = 1;
  closed = false;
  messages: MessageModel[] = [];

  constructor(clientName: string, remoteAddress: string) {
    this.clientName = clientName;
    this.remoteAddress = remoteAddress;
  }

  send(message: MessageModel): void {
    this.messages.push(message);
  }

  sendRaw(data: string): void {
    this.messages.push(JSON.parse(data) as MessageModel);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  lastNetwork(): NetworkMessageModel | undefined {
    return [...this.messages].reverse().find((message): message is NetworkMessageModel => {
      return message.type === MessageType.NETWORK;
    });
  }

  targetedMessages(): Array<ChatMessageModel | TransferMessageModel | ActionMessageModel> {
    return this.messages.filter((message): message is ChatMessageModel | TransferMessageModel | ActionMessageModel => {
      return (
        message.type === MessageType.CHAT ||
        message.type === MessageType.TRANSFER ||
        message.type === MessageType.ACTION
      );
    });
  }

  networkClientIds(): string[] {
    return this.lastNetwork()?.clients.map((client) => client.clientId) ?? [];
  }
}

function initializeClient(manager: ClientManager, client: RecordingClient, secret: string) {
  manager.handleMessage(client, {
    type: MessageType.INITIALIZE,
    secret,
  } as InitializeMessageModel);
}

function joinRoom(manager: ClientManager, client: RecordingClient, networkName = room) {
  manager.handleMessage(client, {
    type: MessageType.NETWORK_NAME,
    networkName,
    deviceType: DeviceType.DESKTOP,
  } as NetworkNameMessageModel);
}

function setupTwoTabsWithObserver() {
  const manager = new ClientManager();
  const observer = new RecordingClient('Observer', '192.0.2.10');
  const firstTab = new RecordingClient('Same Identity', '192.0.2.20');
  const secondTab = new RecordingClient('Same Identity', '192.0.2.20');
  const identitySecret = 'same-identity-two-browser-tabs';

  initializeClient(manager, observer, 'observer-secret-with-one-slot');
  joinRoom(manager, observer);

  initializeClient(manager, firstTab, identitySecret);
  joinRoom(manager, firstTab);

  initializeClient(manager, secondTab, identitySecret);
  joinRoom(manager, secondTab);

  return { manager, observer, firstTab, secondTab, identityId: firstTab.clientId! };
}

function sendFollowUpSequence(manager: ClientManager, sender: RecordingClient, targetId: string) {
  manager.handleMessage(sender, {
    type: MessageType.CHAT,
    targetId,
    message: 'Message after closing the second tab',
    direct: true,
  } as ChatMessageModel);

  manager.handleMessage(sender, {
    type: MessageType.TRANSFER,
    targetId,
    transferId: 'fixed-file-invite',
    fileName: 'ops-sample.txt',
    fileSize: 12,
    fileType: 'text/plain',
  } as TransferMessageModel);

  manager.handleMessage(sender, {
    type: MessageType.ACTION,
    targetId,
    transferId: 'fixed-file-invite',
    action: ActionMessageActionType.CANCEL,
  } as ActionMessageModel);
}

describe('ClientManager multi-window identity', () => {
  it('treats two tabs as one room member and routes follow-ups to the remaining tab', () => {
    const { manager, observer, firstTab, secondTab, identityId } = setupTwoTabsWithObserver();
    const expectedMemberIds = [observer.clientId!, identityId].sort();

    expect(secondTab.messages.some((message) => message.type === MessageType.ERROR)).toBe(false);
    expect(
      manager
        .getNetworkClients(room)
        .map((client) => client.clientId)
        .sort(),
    ).toEqual(expectedMemberIds);

    for (const client of [observer, firstTab, secondTab]) {
      expect(client.networkClientIds().sort()).toEqual(expectedMemberIds);
      expect(client.lastNetwork()?.clients).toHaveLength(2);
    }

    const secondTabMessageCountBeforeClose = secondTab.messages.length;
    secondTab.close();
    manager.removeClient(secondTab);

    expect(secondTab.messages).toHaveLength(secondTabMessageCountBeforeClose);
    expect(
      manager
        .getNetworkClients(room)
        .map((client) => client.clientId)
        .sort(),
    ).toEqual(expectedMemberIds);
    expect(observer.networkClientIds().sort()).toEqual(expectedMemberIds);
    expect(firstTab.networkClientIds().sort()).toEqual(expectedMemberIds);

    sendFollowUpSequence(manager, observer, identityId);

    const deliveredToFirstTab = firstTab.targetedMessages();
    expect(deliveredToFirstTab.map((message) => message.type)).toEqual([
      MessageType.CHAT,
      MessageType.TRANSFER,
      MessageType.ACTION,
    ]);
    expect((deliveredToFirstTab[0] as ChatMessageModel).message).toBe('Message after closing the second tab');
    expect((deliveredToFirstTab[1] as TransferMessageModel).transferId).toBe('fixed-file-invite');
    expect((deliveredToFirstTab[2] as ActionMessageModel).action).toBe(ActionMessageActionType.CANCEL);
    expect(secondTab.targetedMessages()).toHaveLength(0);

    const nextColleague = new RecordingClient('Next Colleague', '192.0.2.30');
    initializeClient(manager, nextColleague, 'next-colleague-secret');
    joinRoom(manager, nextColleague);

    expect(nextColleague.networkName).toBeUndefined();
    expect(nextColleague.messages.at(-1)).toMatchObject({
      type: MessageType.ERROR,
      mode: 'network',
      reason: 'networkFull',
    });
    expect(
      manager
        .getNetworkClients(room)
        .map((client) => client.clientId)
        .sort(),
    ).toEqual(expectedMemberIds);
  });

  it('keeps the identity in the roster when the earliest tab closes and the later tab remains', () => {
    const { manager, observer, firstTab, secondTab, identityId } = setupTwoTabsWithObserver();

    firstTab.close();
    manager.removeClient(firstTab);

    expect(manager.getNetworkClients(room).map((client) => client.clientId)).toEqual(
      expect.arrayContaining([identityId]),
    );
    expect(observer.networkClientIds()).toHaveLength(2);
    expect(secondTab.networkClientIds()).toHaveLength(2);

    sendFollowUpSequence(manager, observer, identityId);

    expect(secondTab.targetedMessages().map((message) => message.type)).toEqual([
      MessageType.CHAT,
      MessageType.TRANSFER,
      MessageType.ACTION,
    ]);
    expect(firstTab.targetedMessages()).toHaveLength(0);
  });
});
