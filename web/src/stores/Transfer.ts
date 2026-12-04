import {
  ActionMessageActionType,
  type ActionMessageModel,
  MessageType,
  type RTCCandidateMessageModel,
  type RTCDescriptionMessageModel,
  type TransferMessageModel,
} from '@filedrop/types';
import { download, toString as fileToString } from 'fitool';
import { fromImage } from 'imtool';
import { makeAutoObservable, runInAction } from 'mobx';
import { nanoid } from 'nanoid';
import { TransferState } from '../types/TransferState.js';
import { isClipboardItemSupported } from '../utils/browser.js';
import { copy } from '../utils/copy.js';
import { createTransferResumeKey, normalizeResumeOffset } from '../utils/transfer.js';
import type { Connection } from './Connection.js';
import type { NetworkStore } from './NetworkStore.js';
import { settingsStore } from './SettingsStore.js';

export interface TransferSettings {
  file?: File;
  targetId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  preview?: string;
  transferId?: string;
  resumeKey?: string;
  lastModified?: number;
  resumeOffset?: number;
  receiving: boolean;
}

export class Transfer {
  blob?: Blob = undefined;
  blobUrl?: string = undefined;
  peerConnection?: RTCPeerConnection = undefined;
  offset?: number = undefined;
  startedAt?: number = undefined;
  state: TransferState;
  text?: string = undefined;
  sortTimestamp: number = Date.now();

  file: File | undefined;
  targetId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  preview: string | undefined;
  transferId: string;
  resumeKey: string;
  lastModified?: number;
  receiving: boolean;
  resumeOffset = 0;
  receivedChunks: ArrayBuffer[] = [];
  receivedBytes = 0;

  private sessionGeneration = 0;
  private terminated = false;

  constructor(
    private network: NetworkStore,
    private connection: Connection,
    settings: TransferSettings,
  ) {
    this.state = settings.receiving ? TransferState.INCOMING : TransferState.OUTGOING;

    this.transferId = settings.transferId ?? nanoid();
    this.resumeKey =
      settings.resumeKey ??
      createTransferResumeKey(
        settings.targetId,
        settings.fileName,
        settings.fileSize,
        settings.fileType,
        settings.lastModified ?? settings.file?.lastModified,
      );
    this.lastModified = settings.lastModified ?? settings.file?.lastModified;
    this.file = settings.file;
    this.targetId = settings.targetId;
    this.fileName = settings.fileName;
    this.fileSize = settings.fileSize;
    this.fileType = settings.fileType;
    this.preview = settings.preview;
    this.receiving = settings.receiving;

    if (settings.receiving) {
      this.receivedBytes = normalizeResumeOffset(settings.resumeOffset ?? 0, this.fileSize);
      this.resumeOffset = this.receivedBytes;
      this.offset = this.receivedBytes || undefined;
    }

    makeAutoObservable(this);
  }

  get canAccept() {
    return this.state === TransferState.INCOMING;
  }

  get isActive() {
    return (
      this.state === TransferState.CONNECTED ||
      this.state === TransferState.CONNECTING ||
      this.state === TransferState.IN_PROGRESS
    );
  }

  get isDone() {
    return this.state === TransferState.COMPLETE || this.state === TransferState.FAILED;
  }

  get canDownload() {
    return this.state === TransferState.COMPLETE && !!this.blobUrl;
  }

  get canCopy() {
    return (
      this.state === TransferState.COMPLETE &&
      (!!this.text || (this.blob && this.fileType.startsWith('image/') && isClipboardItemSupported))
    );
  }

  async copy() {
    if (this.text) {
      await copy(this.text!);
    } else if (this.blob && this.fileType.startsWith('image/')) {
      if (this.fileType === 'image/png') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': this.blob })]);
      } else {
        await navigator.clipboard.write([
          new ClipboardItem({
            'image/png': fromImage(this.blob).then((canvas) => canvas.type('image/png').toBlob()),
          }),
        ]);
      }
    }
  }

  private sendAction(action: ActionMessageActionType) {
    const message: ActionMessageModel = {
      type: MessageType.ACTION,
      transferId: this.transferId,
      targetId: this.targetId,
      action,
    };

    this.connection.send(message);
  }

  cancel() {
    this.terminated = true;
    this.stop();
    this.sendAction(ActionMessageActionType.CANCEL);
    this.network.removeTransfer(this.transferId);
  }

  /**
   * Reuse an unfinished outgoing exchange when the same file is selected again.
   * The receiver answers with the byte prefix it has already stored.
   */
  continueOutgoing(file?: File) {
    if (this.receiving || this.terminated || this.state === TransferState.COMPLETE) {
      return;
    }

    if (file) {
      this.file = file;
      this.lastModified = file.lastModified;
    }

    this.state = TransferState.CONNECTING;
    this.moveToTop();
    this.sendAction(ActionMessageActionType.RESUME);
  }

  handleResumeRequest(sessionId = this.transferId, peerId = this.targetId) {
    if (!this.receiving || this.terminated) {
      return;
    }

    this.state = TransferState.CONNECTING;
    this.moveToTop();

    const message: ActionMessageModel = {
      type: MessageType.ACTION,
      transferId: sessionId,
      targetId: peerId,
      action: ActionMessageActionType.RESUME,
      offset: this.receivedBytes,
    };
    this.connection.send(message);
  }

  handleResumeOffset(offset: unknown) {
    if (this.receiving || this.terminated) {
      return;
    }

    this.resumeOffset = normalizeResumeOffset(offset, this.fileSize);
    this.offset = this.resumeOffset || undefined;
    this.state = TransferState.CONNECTING;
    this.moveToTop();
    void this.start();
  }

  announce() {
    const message: TransferMessageModel = {
      type: MessageType.TRANSFER,
      transferId: this.transferId,
      fileName: this.fileName,
      fileSize: this.fileSize,
      fileType: this.fileType,
      targetId: this.targetId,
      preview: this.preview,
      resumeKey: this.resumeKey,
      lastModified: this.lastModified,
    };

    this.connection.send(message);
  }

  accept() {
    if (!this.canAccept) {
      return;
    }

    this.sendAction(ActionMessageActionType.ACCEPT);
    this.state = TransferState.CONNECTING;
    this.moveToTop();
  }

  validPeerConnection() {
    const peerConnection = this.peerConnection;
    return peerConnection &&
      peerConnection.connectionState !== 'disconnected' &&
      peerConnection.connectionState !== 'failed'
      ? peerConnection
      : undefined;
  }

  addIceCandidate(candidate: RTCIceCandidate) {
    this.validPeerConnection()
      ?.addIceCandidate(candidate)
      .catch(() => {});
  }

  timeElapsed() {
    if (!this.startedAt) {
      return undefined;
    }

    const now = Date.now();
    return (now - this.startedAt) / 1000;
  }

  timeLeft() {
    const offset = this.offset;
    const speed = this.speed();

    if (!offset || !speed) {
      return undefined;
    }

    return Math.round((this.fileSize - offset) / speed);
  }

  speed() {
    const elapsed = this.timeElapsed();
    const offset = this.offset;

    if (!elapsed || offset === undefined) {
      return undefined;
    }

    const sessionBytes = Math.max(0, offset - this.resumeOffset);
    if (!sessionBytes) {
      return undefined;
    }

    return sessionBytes / elapsed;
  }

  uploadSpeed() {
    if (this.receiving) {
      return 0;
    }

    return this.speed() || 0;
  }

  downloadSpeed() {
    if (!this.receiving) {
      return 0;
    }

    return this.speed() || 0;
  }

  private sendDescription(description: RTCSessionDescription) {
    const message: RTCDescriptionMessageModel = {
      type: MessageType.RTC_DESCRIPTION,
      transferId: this.transferId,
      targetId: this.targetId,
      data: description.toJSON(),
    };

    this.connection.send(message);
  }

  private stateFailed() {
    if (this.terminated || this.state === TransferState.COMPLETE) {
      return;
    }

    this.state = TransferState.FAILED;
    this.moveToTop();
  }

  private stateComplete(blob?: Blob) {
    if (this.terminated) {
      return;
    }

    this.state = TransferState.COMPLETE;
    this.moveToTop();

    if (blob) {
      const blobUrl = URL.createObjectURL(blob);
      this.blob = blob;
      this.blobUrl = blobUrl;
      this.textFromBlob(blob);
      if (settingsStore.settings.autoDownload) {
        download(blobUrl, this.fileName);
      }
    }
  }

  private stateConnected() {
    this.state = TransferState.CONNECTED;
    this.startedAt = Date.now();
    this.moveToTop();
  }

  private stateInProgress(offset: number) {
    this.state = TransferState.IN_PROGRESS;
    this.offset = offset;
  }

  private setReceivedBytes(offset: number) {
    this.receivedBytes = offset;
  }

  private moveToTop() {
    this.sortTimestamp = Date.now();
  }

  private async textFromBlob(blob: Blob) {
    if ((this.fileType.startsWith('text/') || !this.fileType) && this.fileSize <= 10 * 1024 * 1024) {
      const text = await fileToString(blob);
      runInAction(() => {
        this.text = text;
      });
    }
  }

  private closePeerConnection() {
    const peerConnection = this.peerConnection;
    this.peerConnection = undefined;

    if (peerConnection) {
      try {
        peerConnection.close();
      } catch {}
    }
  }

  private createConnection() {
    this.closePeerConnection();

    const generation = ++this.sessionGeneration;
    const connection = new RTCPeerConnection(this.network.rtcConfiguration);
    this.peerConnection = connection;

    connection.addEventListener('icecandidate', (e) => {
      if (!e?.candidate || generation !== this.sessionGeneration || this.terminated) {
        return;
      }

      const message: RTCCandidateMessageModel = {
        type: MessageType.RTC_CANDIDATE,
        transferId: this.transferId,
        targetId: this.targetId,
        data: e.candidate,
      };

      this.connection.send(message);
    });

    connection.addEventListener('iceconnectionstatechange', () => {
      if (generation !== this.sessionGeneration || this.terminated || this.isDone) {
        return;
      }

      if (connection.iceConnectionState === 'failed' || connection.iceConnectionState === 'disconnected') {
        this.stateFailed();
      }
    });

    return { connection, generation };
  }

  async start(remoteDescription?: RTCSessionDescriptionInit) {
    if (remoteDescription?.type === 'answer') {
      this.validPeerConnection()
        ?.setRemoteDescription(remoteDescription)
        .catch(() => {});
      return;
    }

    let lastUpdate = 0;
    const progressUpdate = (offset: number) => {
      const now = Date.now();

      if (now - lastUpdate > 50) {
        lastUpdate = now;
        this.stateInProgress(offset);
      }
    };

    if (this.receiving) {
      if (!remoteDescription) {
        return;
      }

      const { connection, generation } = this.createConnection();
      await connection.setRemoteDescription(remoteDescription);
      if (this.terminated || generation !== this.sessionGeneration) {
        connection.close();
        return;
      }

      const answer = await connection.createAnswer();
      await connection.setLocalDescription(answer);
      if (this.terminated || generation !== this.sessionGeneration) {
        connection.close();
        return;
      }

      this.sendDescription(connection.localDescription!);

      const chunks = this.receivedChunks;
      let offset = this.receivedBytes;
      this.resumeOffset = this.receivedBytes;

      connection.addEventListener('datachannel', (event) => {
        this.stateConnected();
        this.stateInProgress(offset);

        const channel = event.channel;
        channel.binaryType = 'arraybuffer';

        channel.addEventListener('message', (event) => {
          if (generation !== this.sessionGeneration || this.terminated) {
            return;
          }

          const chunk = event.data as ArrayBuffer;
          chunks.push(chunk);
          offset += chunk.byteLength;
          this.setReceivedBytes(offset);
          progressUpdate(offset);

          if (offset >= this.fileSize) {
            this.stateComplete(new Blob(chunks, { type: this.fileType }));
            channel.close();
            connection.close();
          }
        });

        channel.addEventListener('close', () => {
          if (generation !== this.sessionGeneration || this.terminated) {
            return;
          }

          if (offset < this.fileSize) {
            this.stateFailed();
          } else if (!this.isDone) {
            this.stateComplete(new Blob(chunks, { type: this.fileType }));
            connection.close();
          }
        });
      });
    } else {
      const { connection, generation } = this.createConnection();
      const file = this.file!;
      const startOffset = this.resumeOffset;

      connection.addEventListener('negotiationneeded', async () => {
        if (generation !== this.sessionGeneration || this.terminated) {
          return;
        }

        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);
        this.sendDescription(connection.localDescription!);
      });

      const channel = connection.createDataChannel('sendDataChannel');
      channel.binaryType = 'arraybuffer';

      channel.addEventListener('open', () => {
        const bufferSize = connection.sctp?.maxMessageSize || 65535;
        this.stateConnected();
        this.stateInProgress(startOffset);

        const fileReader = new FileReader();
        let offset = startOffset;

        const nextSlice = (currentOffset: number) => {
          if (generation !== this.sessionGeneration || this.terminated) {
            return;
          }

          const slice = file.slice(currentOffset, currentOffset + bufferSize);
          fileReader.readAsArrayBuffer(slice);
        };

        fileReader.addEventListener('load', (e) => {
          if (generation !== this.sessionGeneration || this.terminated || this.isDone) {
            return;
          }

          const buffer = e.target!.result as ArrayBuffer;

          try {
            channel.send(buffer);
          } catch {
            this.stateFailed();
            channel.close();
            return;
          }

          offset += buffer.byteLength;
          progressUpdate(offset);

          if (offset >= file.size) {
            this.stateComplete();
            // Uncomment the next line if there are issues with transfers getting stuck at 100%.
            // channel.close();
          } else if (channel.bufferedAmount < bufferSize / 2) {
            nextSlice(offset);
          }
        });

        channel.bufferedAmountLowThreshold = bufferSize / 2;
        channel.addEventListener('bufferedamountlow', () => nextSlice(offset));

        nextSlice(startOffset);
      });

      channel.addEventListener('close', () => {
        if (generation !== this.sessionGeneration || this.terminated) {
          return;
        }

        if (!this.isDone) {
          this.stateFailed();
        }

        connection.close();
      });
    }
  }

  stop() {
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
    }

    this.terminated = true;
    this.closePeerConnection();
  }
}
