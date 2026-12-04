import {
  type AppInfoMessageModel,
  type ClientInfoMessageModel,
  type ClientModel,
  type DisconnectedMessageModel,
  type ErrorMessageModel,
  type LocalNetworksMessageModel,
  type MessageModel,
  MessageType,
  type NetworkMessageModel,
  type NetworkModel,
  type PingMessageModel,
  type TargetedMessageModel,
} from '@filedrop/types';
import { abuseEmail, appName, maxNetworkClients, maxSize, noticeText, noticeUrl, requireCrypto } from './config.js';
import type { Client } from './types/Client.js';
import { secretToId } from './utils/id.js';
import { rtcConfiguration } from './utils/rtcConfiguration.js';
import {
  isActionMessageModel,
  isChatMessageModel,
  isClientNameMessageModel,
  isEncryptedMessageModel,
  isInitializeMessageModel,
  isNetworkNameMessageModel,
  isRTCCandidateMessageModel,
  isRTCDescriptionMessageModel,
  isTransferMessageModel,
} from './utils/validation.js';

export class ClientManager {
  private clients = new Set<Client>();

  constructor() {
    this.sendNetworkMessage = this.sendNetworkMessage.bind(this);
  }

  sendAppInfo(client: Client) {
    const message: AppInfoMessageModel = {
      type: MessageType.APP_INFO,
      remoteAddress: client.remoteAddress,
      maxSize,
      noticeText,
      noticeUrl,
      appName,
      abuseEmail,
      requireCrypto,
    };

    client.send(message);
  }

  handleMessage(client: Client, message: MessageModel) {
    client.lastSeen = new Date();

    if (isInitializeMessageModel(message)) {
      if (client.initialized) {
        return;
      }

      if (!message.publicKey && requireCrypto) {
        this.disconnectClient(client, 'cryptoRequired');
        return;
      }

      client.initialized = true;
      client.secret = message.secret;
      client.clientId = secretToId(client.secret);
      client.publicKey = message.publicKey;

      const localNetworks = this.getLocalNetworks(client);

      this.clients.add(client);

      const clientInfoMessage: ClientInfoMessageModel = {
        type: MessageType.CLIENT_INFO,
        clientId: client.clientId,
        suggestedClientName: client.clientName,
        suggestedNetworkName: localNetworks[0]?.name,
        localNetworks,
        rtcConfiguration: rtcConfiguration(client.clientId),
      };
      client.send(clientInfoMessage);

      return;
    }

    if (!client.initialized || !client.clientId) {
      return;
    }

    if (isNetworkNameMessageModel(message)) {
      const name = message.networkName.toUpperCase();
      const networkClients = this.getNetworkClients(name);
      const isExistingIdentity = networkClients.some((networkClient) => networkClient.clientId === client.clientId);

      // Multiple windows/tabs can use the same identity. Their connections are
      // delivery endpoints for one room member, so a duplicate connection does
      // not consume another member slot.
      if (networkClients.length >= maxNetworkClients && !isExistingIdentity) {
        this.sendError(client, 'network', 'networkFull');
        return;
      }

      client.deviceType = message.deviceType;
      this.setNetworkName(client, name);
    } else if (isClientNameMessageModel(message)) {
      const clients = [...this.clients].filter((c) => c.clientId === client.clientId);

      for (const client of clients) {
        client.clientName = message.clientName;

        if (client.networkName) {
          this.setNetworkName(client, client.networkName);
        }
      }
    } else if (requireCrypto && !isEncryptedMessageModel(message)) {
      // Ignore unencrypted messages when running with required E2E crypto.
    } else if (
      isActionMessageModel(message) ||
      isRTCDescriptionMessageModel(message) ||
      isRTCCandidateMessageModel(message) ||
      isEncryptedMessageModel(message) ||
      isTransferMessageModel(message) ||
      isChatMessageModel(message)
    ) {
      this.sendMessage(client.clientId, message);
    }
  }

  disconnectClient(client: Client, reason: string) {
    const message: DisconnectedMessageModel = {
      type: MessageType.DISCONNECTED,
      reason,
    };
    client.send(message);
    client.close();
    this.removeClient(client);
  }

  sendError(client: Client, mode: ErrorMessageModel['mode'], reason: string) {
    const message: ErrorMessageModel = {
      type: MessageType.ERROR,
      mode,
      reason,
    };
    client.send(message);
  }

  sendMessage(fromClientId: string, message: TargetedMessageModel) {
    if (!message.targetId || message.targetId === fromClientId) {
      return;
    }

    const data = {
      ...message,
      clientId: fromClientId,
    };

    const targets = this.getConnectionsByClientId(message.targetId);
    this.broadcast(data, targets);
  }

  getConnectionsByClientId(clientId: string): Client[] {
    return [...this.clients].filter((client) => client.clientId === clientId);
  }

  sendLocalNetworksMessage(client: Client) {
    const localClients = this.getLocalClients(client);
    const localNetworks = this.getLocalNetworks(client);

    const localNetworksMessage: LocalNetworksMessageModel = {
      type: MessageType.LOCAL_NETWORKS,
      localNetworks,
    };
    this.broadcast(localNetworksMessage, localClients);
  }

  getNetworkClients(networkName: string): Client[] {
    const clients = [...this.clients].filter((client) => client.networkName === networkName);

    const uniqueClientsById = new Map<string, Client>();

    for (const client of clients) {
      const clientId = client.clientId ?? '';
      const existingClient = uniqueClientsById.get(clientId);

      if (!existingClient || client.firstSeen.getTime() < existingClient.firstSeen.getTime()) {
        uniqueClientsById.set(clientId, client);
      }
    }

    const uniqueClients = [...uniqueClientsById.values()];
    uniqueClients.sort((a, b) => b.firstSeen.getTime() - a.firstSeen.getTime());

    return uniqueClients;
  }

  sendNetworkMessage(networkName: string) {
    const networkClients = this.getNetworkClients(networkName);
    const networkConnections = [...this.clients].filter(
      (client) => client.networkName === networkName && !!client.clientId,
    );

    networkConnections.forEach((recipient) => {
      try {
        const clients: ClientModel[] = networkClients.map((otherClient) => {
          return {
            clientId: otherClient.clientId!,
            clientName: otherClient.clientName,
            publicKey: otherClient.publicKey,
            isLocal: otherClient.remoteAddress === recipient.remoteAddress,
            deviceType: otherClient.deviceType,
          };
        });

        const networkMessage: NetworkMessageModel = {
          type: MessageType.NETWORK,
          clients,
        };

        recipient.send(networkMessage);
      } catch {}
    });
  }

  setNetworkName(client: Client, networkName?: string) {
    const previousNetworkName = client.networkName;
    client.networkName = networkName;

    if (previousNetworkName && previousNetworkName !== networkName) {
      this.sendNetworkMessage(previousNetworkName);
    }

    if (networkName) {
      this.sendNetworkMessage(networkName);
    }

    this.sendLocalNetworksMessage(client);
  }

  getLocalClients(client: Client) {
    return [...this.clients]
      .filter((c) => c.remoteAddress === client.remoteAddress && c.networkName)
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  }

  getLocalNetworks(client: Client): NetworkModel[] {
    const localClients = this.getLocalClients(client);
    const networkNames = new Set<string>();

    for (const client of localClients) {
      if (client.networkName) {
        networkNames.add(client.networkName);
      }
    }

    const networks: NetworkModel[] = [];
    for (const name of networkNames.values()) {
      networks.push({
        name,
        clients: this.getNetworkClients(name).map((otherClient) => {
          return {
            clientId: otherClient.clientId!,
            clientName: otherClient.clientName,
            isLocal: otherClient.remoteAddress === client.remoteAddress,
          };
        }),
      });
    }

    networks.sort((a, b) => b.clients.length - a.clients.length);
    return networks;
  }

  broadcast(message: MessageModel, clients?: Client[]) {
    if (!clients) {
      clients = [...this.clients];
    }
    const data = JSON.stringify(message);

    for (const client of clients) {
      try {
        client.sendRaw(data);
      } catch {
        this.removeClient(client);
        client.close();
      }
    }
  }

  pingClients() {
    const pingMessage: PingMessageModel = {
      type: MessageType.PING,
      timestamp: Date.now(),
    };

    this.broadcast(pingMessage);
  }

  removeClient(client: Client) {
    this.setNetworkName(client, undefined);
    this.clients.delete(client);
  }

  removeBrokenClients() {
    for (const client of this.clients) {
      if (client.readyState <= 1) {
        continue;
      }

      this.setNetworkName(client, undefined);
      this.clients.delete(client);
    }
  }

  removeInactiveClients() {
    const minuteAgo = new Date(Date.now() - 1000 * 20);

    this.clients.forEach((client) => {
      if (client.readyState !== 1) return;

      if (client.lastSeen < minuteAgo) {
        this.removeClient(client);
        client.close();
      }
    });
  }
}
