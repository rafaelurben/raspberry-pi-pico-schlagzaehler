import { BehaviorSubject, Observable, Subject } from 'rxjs';
import { DEFAULT_SERIAL_CONFIG, SerialConfig } from '../../config/serial.config';
import { ConnectionState } from '../models/connection-state.type';
import { DeviceMetadata, TransportType } from '../models/device.model';
import { DeviceTransport, TransportEvent } from './device-transport.interface';
import { DualEventParser } from '../protocol/parser/dual-event-parser';
import type { WebSerialTransportFactory } from './web-serial-transport-factory.service';

/**
 * Web Serial implementation of DeviceTransport.
 * Connects to a W3C Web Serial SerialPort and continuously streams incoming binary frames and ASCII lines.
 */
export class WebSerialTransport implements DeviceTransport {
  readonly transportType: TransportType = 'serial';

  private readonly stateSubject = new BehaviorSubject<ConnectionState>('disconnected');
  private readonly eventsSubject = new Subject<TransportEvent>();
  private readonly errorsSubject = new Subject<Error>();

  readonly state$: Observable<ConnectionState> = this.stateSubject.asObservable();
  readonly events$: Observable<TransportEvent> = this.eventsSubject.asObservable();
  readonly errors$: Observable<Error> = this.errorsSubject.asObservable();

  private readonly parser = new DualEventParser();
  private readonly textEncoder = new TextEncoder();
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private isDisconnecting = false;
  private isReading = false;
  private cachedMetadata?: DeviceMetadata;

  private readonly handlePortDisconnect = (): void => {
    if (this.port) {
      this.factory?.releasePort?.(this.port, this);
    }
    if (!this.isDisconnecting && this.stateSubject.value !== 'disconnected') {
      this.stateSubject.next('disconnected');
    }
  };

  constructor(
    private port: SerialPort | null,
    private readonly config: SerialConfig = DEFAULT_SERIAL_CONFIG,
    private readonly factory?: WebSerialTransportFactory,
    initialMetadata?: DeviceMetadata,
  ) {
    this.cachedMetadata = initialMetadata ? { ...initialMetadata } : undefined;
    if (port) {
      const portMeta = this.extractMetadata(port);
      if (portMeta) {
        this.cachedMetadata = { ...this.cachedMetadata, ...portMeta };
      }
      port.addEventListener?.('disconnect', this.handlePortDisconnect);
    }
  }

  /**
   * Returns the underlying SerialPort instance, or null if not yet bound.
   */
  getPort(): SerialPort | null {
    return this.port;
  }

  /**
   * Retrieves USB vendor and product ID from port metadata if available.
   */
  getMetadata(): DeviceMetadata | undefined {
    const portMeta = this.port ? this.extractMetadata(this.port) : undefined;
    return portMeta ?? this.cachedMetadata;
  }

  private extractMetadata(port: SerialPort): DeviceMetadata | undefined {
    try {
      const info = port.getInfo();
      return {
        usbVendorId: info.usbVendorId,
        usbProductId: info.usbProductId,
      };
    } catch {
      return undefined;
    }
  }

  private setPort(newPort: SerialPort): void {
    if (this.port && this.port !== newPort) {
      this.factory?.releasePort?.(this.port, this);
      this.port.removeEventListener?.('disconnect', this.handlePortDisconnect);
    }
    this.port = newPort;
    const meta = this.extractMetadata(newPort);
    if (meta) {
      this.cachedMetadata = { ...this.cachedMetadata, ...meta };
    }
    this.port.addEventListener?.('disconnect', this.handlePortDisconnect);
  }

  private async openCurrentPort(): Promise<void> {
    if (!this.port) {
      throw new Error('No serial port assigned.');
    }
    if (!this.port.readable && !this.port.writable) {
      await this.port.open({
        baudRate: this.config.baudRate,
        dataBits: this.config.dataBits,
        stopBits: this.config.stopBits,
        parity: this.config.parity,
        bufferSize: this.config.bufferSize,
      });
    }
  }

  /**
   * Opens the serial port and initiates the read loop.
   * If no port is bound yet (e.g. after a page reload) or the current port cannot be opened
   * (e.g. because the device was unplugged/replugged and the port handle is stale),
   * it tries to reconnect via navigator.serial.getPorts() first before showing the native browser port picker.
   */
  async connect(): Promise<void> {
    if (this.stateSubject.value === 'connected' || this.stateSubject.value === 'connecting') {
      return;
    }

    // Ensure any previous broken connection resources are cleaned up before reopening
    await this.cleanupBeforeReconnect();

    this.stateSubject.next('connecting');
    this.isDisconnecting = false;

    // 1. Try direct connection with current port (if assigned and not owned by another transport)
    let directError: unknown;
    if (this.port && !this.factory?.isPortInUse?.(this.port, this)) {
      const currentPort = this.port;
      try {
        this.factory?.claimPort?.(currentPort, this);
        await this.openCurrentPort();
        this.stateSubject.next('connected');
        this.startReading();
        return;
      } catch (err) {
        this.factory?.releasePort?.(currentPort, this);
        directError = err;
      }
    }

    // If direct connect failed (or no port is bound) and no factory is available or unsupported, fail immediately
    if (!this.factory || !this.factory.isSupported()) {
      const error =
        directError instanceof Error
          ? directError
          : new Error(
              directError !== undefined
                ? String(directError)
                : 'The Web Serial API is not supported in this browser.',
            );
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      throw error;
    }

    // 2. Try reconnecting via navigator.serial.getPorts() first before showing the picker
    try {
      const ports = await this.factory.getPorts();
      const matchedPort = this.factory.findMatchingPort(ports, this.cachedMetadata, this);
      if (matchedPort && !this.factory.isPortInUse?.(matchedPort, this)) {
        try {
          this.factory.claimPort?.(matchedPort, this);
          this.setPort(matchedPort);
          await this.openCurrentPort();
          this.stateSubject.next('connected');
          this.startReading();
          return;
        } catch {
          this.factory.releasePort?.(matchedPort, this);
          // Fall through to requestPort picker below
        }
      }
    } catch {
      // Fall through to requestPort picker below
    }

    // 3. Fallback to native browser picker (requestPort)
    let claimedPickedPort: SerialPort | null = null;
    try {
      const pickedPort = await this.factory.requestPort();
      if (this.factory.isPortInUse?.(pickedPort, this)) {
        throw new Error('Selected serial port is already in use by another device.');
      }
      this.factory.claimPort?.(pickedPort, this);
      claimedPickedPort = pickedPort;
      this.setPort(pickedPort);
      await this.openCurrentPort();
      this.stateSubject.next('connected');
      this.startReading();
    } catch (err) {
      if (claimedPickedPort) {
        this.factory.releasePort?.(claimedPickedPort, this);
      }
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        this.stateSubject.next('disconnected');
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      throw error;
    }
  }

  /**
   * Adopts a new SerialPort instance (e.g. upon auto-reconnect) and connects directly without showing a picker.
   */
  async reconnectWithPort(newPort: SerialPort): Promise<void> {
    if (this.stateSubject.value === 'connected' || this.stateSubject.value === 'connecting') {
      return;
    }
    if (this.factory?.isPortInUse?.(newPort, this)) {
      const error = new Error('Selected serial port is already in use by another device.');
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      throw error;
    }

    await this.cleanupBeforeReconnect();
    this.setPort(newPort);
    this.stateSubject.next('connecting');
    this.isDisconnecting = false;

    try {
      this.factory?.claimPort?.(newPort, this);
      await this.openCurrentPort();
      this.stateSubject.next('connected');
      this.startReading();
    } catch (err) {
      this.factory?.releasePort?.(newPort, this);
      const error = err instanceof Error ? err : new Error(String(err));
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      throw error;
    }
  }

  /**
   * Writes a newline-delimited command string or raw binary packet to the serial port.
   */
  async send(data: string | Uint8Array): Promise<void> {
    if (this.stateSubject.value !== 'connected') {
      throw new Error('Cannot send data: device is not connected.');
    }
    if (!this.port?.writable) {
      throw new Error('Serial port writable stream is not available.');
    }

    const bytes =
      typeof data === 'string'
        ? this.textEncoder.encode(data.endsWith('\n') ? data : `${data}\n`)
        : data;

    const writer = this.port.writable.getWriter();

    try {
      await writer.write(bytes);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.errorsSubject.next(error);
      throw error;
    } finally {
      try {
        writer.releaseLock();
      } catch {
        // Lock might already be released
      }
    }
  }

  private async cleanupBeforeReconnect(): Promise<void> {
    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        // Ignore cancellation errors
      }
      this.cleanupReader();
    }

    if (this.port && !this.factory?.isPortInUse?.(this.port, this)) {
      this.factory?.releasePort?.(this.port, this);
      try {
        await this.port.close();
      } catch {
        // Port may already be closed
      }
    }

    this.parser.reset();
  }

  private startReading(): void {
    if (!this.port?.readable) {
      const error = new Error('Serial port readable stream is not available');
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      return;
    }

    this.isReading = true;
    this.reader = this.port.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;

    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      while (this.isReading && this.reader) {
        const { value, done } = await this.reader.read();
        if (done) {
          break;
        }
        if (value) {
          const events = this.parser.push(value);
          for (const event of events) {
            this.eventsSubject.next(event);
          }
        }
      }
    } catch (err) {
      // If we are disconnecting intentionally, do not report an error
      if (!this.isDisconnecting) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.stateSubject.next('error');
        this.errorsSubject.next(error);
      }
    } finally {
      this.isReading = false;
      this.cleanupReader();

      // If disconnected unexpectedly (not via disconnect()), release port ownership and transition out of connected state
      if (!this.isDisconnecting) {
        if (this.port) {
          this.factory?.releasePort?.(this.port, this);
        }
        if (this.stateSubject.value === 'connected') {
          this.stateSubject.next('disconnected');
        }
      }
    }
  }

  private cleanupReader(): void {
    if (this.reader) {
      try {
        this.reader.releaseLock();
      } catch {
        // Lock might already be released
      }
      this.reader = null;
    }
  }

  /**
   * Gracefully cancels reading, closes the serial port, and resets state.
   */
  async disconnect(): Promise<void> {
    if (this.stateSubject.value === 'disconnected') {
      return;
    }

    this.isDisconnecting = true;
    this.isReading = false;

    try {
      await this.cleanupBeforeReconnect();
      this.stateSubject.next('disconnected');
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.stateSubject.next('error');
      this.errorsSubject.next(error);
      throw error;
    } finally {
      this.isDisconnecting = false;
    }
  }
}
