import {
  ActionMessageActionType,
  type ActionMessageModel,
  type ClientModel,
  type ClientNameMessageModel,
  type Message,
  MessageType,
  type NetworkModel,
  type NetworkNameMessageModel,
  type TransferMessageModel,
} from '@filedrop/types';
import { canvas } from 'imtool';
import { makeAutoObservable } from 'mobx';
import { defaultAppName } from '../config.js';
import { TransferState } from '../types/TransferState.js';
import { deviceType } from '../utils/browser.js';
import { getItem, setItem } from '../utils/storage.js';
import { createTransferResumeKey } from '../utils/transfer.js';
import { replaceUrlParameters } from '../utils/url.js';
import type { Connection } from './Connection.js';
import { settingsStore } from './SettingsStore.js';
import { Transfer, type TransferSettings } from './Transfer.js';

export class NetworkStore {
  maxSize = 0;
  appName = defaultAppName;
  rtcConfiguration?: RTCConfiguration = undefined;
  localNetworks: NetworkModel[] = [];

  clientName?: string = getItem('clientName', undefined);
  networkName?: string = undefined;
  networkError?: string = undefined;

  networkClients: Map<string, ClientModel> = new Map();
  transfers: Map<string, Transfer> = new Map();
  private transferAliases: Map<string, string> = new Map();
  private transferGroups: Map<string, string> = new Map();

  constructor(private connection: Connection) {
    makeAutoObservable(this);

    connection.on('message', (message) => this.onMessage(message));
  }

  get transferList() {
    const list = [...this.transfers.values()];
    list.sort((a, b) => b.sortTimestamp - a.sortTimestamp);
    return list;
  }

  get incomingTransfers() {
    return this.transferList.filter((transfer) => transfer.state === TransferState.INCOMING);
  }

  get outgoingTransfers() {
    return this.transferList.filter((transfer) => transfer.state === TransferState.OUTGOING);
  }

  get activeTransfers() {
    return this.transferList.filter((transfer) => transfer.isActive);
  }

  get doneTransfers() {
    return this.transferList.filter((transfer) => transfer.isDone);
  }

  get otherNetworks() {
    return this.localNetworks.filter((network) => network.name.toUpperCase() !== this.networkName?.toUpperCase());
  }

  get currentClient() {
    if (!this.connection.clientId) {
      return undefined;
    }

    return this.networkClients.get(this.connection.clientId);
  }

  get clients() {
    return [...this.networkClients.values()].filter((client) => client.clientId !== this.connection.clientId);
  }

  getTransfer(id: string): Transfer | undefined {
    return this.transfers.get(id) ?? this.transfers.get(this.transferAliases.get(id) ?? '');
  }

  private registerTransfer(transfer: Transfer, ...aliases: string[]) {
    this.transfers.set(transfer.transferId, transfer);
    this.transferAliases.set(transfer.transferId, transfer.transferId);
    this.transferGroups.set(transfer.resumeKey, transfer.transferId);

    for (const alias of aliases) {
      if (alias && alias !== transfer.transferId) {
        this.transferAliases.set(alias, transfer.transferId);
      }
    }
  }

  private aliasTransfer(transfer: Transfer, aliasId: string) {
    if (aliasId && aliasId !== transfer.transferId) {
      this.transferAliases.set(aliasId, transfer.transferId);
    }
  }

  private findResumableTransfer(resumeKey: string, receiving: boolean): Transfer | undefined {
    const groupedId = this.transferGroups.get(resumeKey);
    const groupedTransfer = groupedId ? this.transfers.get(groupedId) : undefined;

    if (
      groupedTransfer &&
      groupedTransfer.receiving === receiving &&
      groupedTransfer.state !== TransferState.COMPLETE
    ) {
      return groupedTransfer;
    }

    return this.transferList.find(
      (transfer) =>
        transfer.resumeKey === resumeKey &&
        transfer.receiving === receiving &&
        transfer.state !== TransferState.COMPLETE,
    );
  }

  private sendResumeResponse(transferId: string, targetId: string, offset: number) {
    const message: ActionMessageModel = {
      type: MessageType.ACTION,
      transferId,
      targetId,
      action: ActionMessageActionType.RESUME,
      offset,
    };

    this.connection.send(message);
  }

  updateTitle() {
    const incomingTransferCount = this.incomingTransfers.length;

    if (incomingTransferCount > 0) {
      document.title = `(${incomingTransferCount}) ${this.appName}`;
    } else {
      document.title = this.appName;
    }
  }

  updateClientName(clientName: string) {
    const message: ClientNameMessageModel = {
      type: MessageType.CLIENT_NAME,
      clientName,
    };

    this.connection.send(message);
    this.clientName = clientName;
    setItem('clientName', clientName);
  }

  updateNetworkName(networkName: string) {
    const message: NetworkNameMessageModel = {
      type: MessageType.NETWORK_NAME,
      networkName,
      deviceType,
    };

    this.networkName = networkName;
    this.connection.send(message);
  }

  async createTransfer(file: File, targetId: string) {
    let preview: string | undefined;

    if (file.type.startsWith('image/')) {
      const maxSize = this.maxSize;
      try {
        const newCanvas = await canvas.fromFile(file);
        const url = canvas.thumbnail(newCanvas, 100, true).toDataURL('image/jpeg', 0.65);

        // Ensure the URL isn't too long.
        if (url.length < maxSize * 0.75) {
          preview = url;
        }
      } catch {}
    }

    const transferSettings: Omit<TransferSettings, 'targetId'> = {
      file,
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type || 'application/octet-stream',
      preview,
      receiving: false,
    };

    if (targetId === 'everyone') {
      for (const client of this.clients) {
        this.sendTransfer({ ...transferSettings, targetId: client.clientId });
      }
    } else {
      this.sendTransfer({ ...transferSettings, targetId });
    }
  }

  private sendTransfer(settings: TransferSettings) {
    const resumeKey =
      settings.resumeKey ??
      createTransferResumeKey(
        settings.targetId,
        settings.fileName,
        settings.fileSize,
        settings.fileType,
        settings.lastModified ?? settings.file?.lastModified,
      );

    const existingTransfer = this.findResumableTransfer(resumeKey, false);
    if (existingTransfer) {
      existingTransfer.continueOutgoing(settings.file);
      return existingTransfer;
    }

    const transfer = new Transfer(this, this.connection, { ...settings, resumeKey });
    this.registerTransfer(transfer);
    transfer.announce();

    return transfer;
  }

  removeTransfer(id: string) {
    const canonicalId = this.transferAliases.get(id) ?? id;
    const transfer = this.transfers.get(canonicalId) ?? this.transfers.get(id);

    if (!transfer) {
      return;
    }

    transfer.stop();
    this.transfers.delete(transfer.transferId);

    for (const [aliasId, aliasCanonicalId] of this.transferAliases) {
      if (aliasCanonicalId === transfer.transferId) {
        this.transferAliases.delete(aliasId);
      }
    }

    if (this.transferGroups.get(transfer.resumeKey) === transfer.transferId) {
      this.transferGroups.delete(transfer.resumeKey);
    }
  }

  private handleTransferMessage(message: TransferMessageModel) {
    const senderId = message.clientId;
    if (!senderId) {
      return;
    }

    const resumeKey =
      message.resumeKey ??
      createTransferResumeKey(senderId, message.fileName, message.fileSize, message.fileType, message.lastModified);

    if (this.getTransfer(message.transferId)) {
      return;
    }

    const existingTransfer = this.findResumableTransfer(resumeKey, true);
    if (existingTransfer) {
      this.aliasTransfer(existingTransfer, message.transferId);
      this.sendResumeResponse(message.transferId, senderId, existingTransfer.receivedBytes);
      return;
    }

    const transfer = new Transfer(this, this.connection, {
      ...message,
      targetId: senderId,
      preview: message.preview?.startsWith('data:') ? message.preview : undefined,
      resumeKey,
      receiving: true,
    });

    this.registerTransfer(transfer);
    if (settingsStore.settings.autoAccept) {
      transfer.accept();
    }
  }

  async onMessage(message: Message) {
    switch (message.type) {
      case MessageType.APP_INFO:
        if (message.appName) {
          this.appName = message.appName;
          this.updateTitle();
        }

        this.maxSize = message.maxSize;
        break;
      case MessageType.CLIENT_INFO: {
        const rtcConfiguration = message.rtcConfiguration as RTCConfiguration;

        // If the server is allowed to set other properties it may result in a potential privacy breach.
        // Let's make sure that doesn't happen.
        // TODO: add other properties if neccessary.
        if (rtcConfiguration.iceServers && Array.isArray(rtcConfiguration.iceServers)) {
          this.rtcConfiguration = {
            iceServers: rtcConfiguration.iceServers.map((server) => ({
              ...server,
              urls: Array.isArray(server.urls)
                ? server.urls.map(replaceUrlParameters)
                : replaceUrlParameters(server.urls),
            })),
          };
        } else {
          this.rtcConfiguration = undefined;
        }

        const clientName = this.clientName || message.suggestedClientName;
        if (clientName) {
          this.updateClientName(clientName);
        }

        if (this.networkName) {
          this.updateNetworkName(this.networkName);
        }
        break;
      }
      case MessageType.ERROR:
        if (message.mode === 'network') {
          this.networkError = message.reason;
        }
        break;
      case MessageType.NETWORK:
        this.networkError = undefined;
        this.networkClients.clear();

        for (const client of message.clients) {
          this.networkClients.set(client.clientId, client);
        }
        break;
      case MessageType.LOCAL_NETWORKS:
        this.localNetworks = message.localNetworks;
        break;
      case MessageType.TRANSFER:
        this.handleTransferMessage(message);
        break;
      case MessageType.ACTION:
        switch (message.action) {
          case ActionMessageActionType.CANCEL:
            this.removeTransfer(message.transferId);
            break;
          case ActionMessageActionType.ACCEPT:
            this.getTransfer(message.transferId)?.start();
            break;
          case ActionMessageActionType.RESUME: {
            const transfer = this.getTransfer(message.transferId);
            if (!transfer) {
              break;
            }

            if (transfer.receiving) {
              transfer.handleResumeRequest(message.transferId, message.clientId ?? transfer.targetId);
            } else {
              transfer.handleResumeOffset(message.offset);
            }
            break;
          }
        }
        break;
      case MessageType.RTC_DESCRIPTION:
        this.getTransfer(message.transferId)?.start(message.data);
        break;
      case MessageType.RTC_CANDIDATE:
        this.getTransfer(message.transferId)?.addIceCandidate(message.data);
        break;
    }
  }
}
