import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import {
  ALLOWED_SERIAL_USB_FILTERS,
  DEFAULT_SERIAL_CONFIG,
  SerialConfig,
} from '../../config/serial.config';
import { DeviceMetadata } from '../models/device.model';
import { DeviceTransport } from './device-transport.interface';
import { WebSerialTransport } from './web-serial-transport';

@Injectable({ providedIn: 'root' })
export class WebSerialTransportFactory {
  private readonly activePortOwners = new Map<SerialPort, DeviceTransport>();

  /**
   * Observable stream that emits newly connected SerialPort instances when physical serial devices
   * are plugged in.
   */
  readonly connect$: Observable<SerialPort> = new Observable<SerialPort>((subscriber) => {
    if (!this.isSupported()) {
      return;
    }

    const handler = (event: Event): void => {
      const port = (event as { port?: SerialPort }).port ?? (event.target as SerialPort);
      if (port) {
        subscriber.next(port);
      }
    };

    navigator.serial.addEventListener('connect', handler);
    return () => {
      navigator.serial.removeEventListener('connect', handler);
    };
  });

  /**
   * Checks whether the current browser environment supports the Web Serial API.
   */
  isSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      'serial' in navigator &&
      navigator.serial != null
    );
  }

  /**
   * Claims exclusive ownership of a SerialPort for the given transport while connecting/connected.
   */
  claimPort(port: SerialPort, owner: DeviceTransport): void {
    this.activePortOwners.set(port, owner);
  }

  /**
   * Releases ownership of a SerialPort if it is currently claimed by the given transport.
   */
  releasePort(port: SerialPort, owner: DeviceTransport): void {
    if (this.activePortOwners.get(port) === owner) {
      this.activePortOwners.delete(port);
    }
  }

  /**
   * Checks whether a SerialPort is currently in use (claimed by another transport or already open).
   */
  isPortInUse(port: SerialPort, excludeTransport?: DeviceTransport): boolean {
    const owner = this.activePortOwners.get(port);
    if (owner) {
      return owner !== excludeTransport;
    }
    return Boolean(port.readable || port.writable);
  }

  /**
   * Retrieves all previously authorized serial ports available in the current browser session.
   */
  async getPorts(): Promise<SerialPort[]> {
    if (!this.isSupported()) {
      return [];
    }
    return await navigator.serial.getPorts();
  }

  /**
   * Prompts the user to select a serial port using the browser's native device picker.
   */
  async requestPort(): Promise<SerialPort> {
    if (!this.isSupported()) {
      throw new Error('The Web Serial API is not supported in this browser.');
    }
    return await navigator.serial.requestPort({
      filters: ALLOWED_SERIAL_USB_FILTERS,
    });
  }

  /**
   * Finds a single unambiguous, unopened SerialPort that matches the target device metadata
   * (matching usbVendorId and usbProductId), or the sole available port if only one exists.
   * Returns null if multiple available ports share the same VID/PID to avoid connecting to the wrong device.
   */
  findMatchingPort(
    ports: readonly SerialPort[],
    metadata?: DeviceMetadata,
    excludeTransport?: DeviceTransport,
  ): SerialPort | null {
    const availablePorts = ports.filter((port) => !this.isPortInUse(port, excludeTransport));
    if (availablePorts.length === 0) {
      return null;
    }

    const targetVendor = metadata?.usbVendorId;
    const targetProduct = metadata?.usbProductId;

    if (targetVendor !== undefined) {
      const matches = availablePorts.filter((port) => {
        try {
          const info = port.getInfo();
          const vendorMatch = info.usbVendorId === targetVendor;
          const productMatch = targetProduct === undefined || info.usbProductId === targetProduct;
          return vendorMatch && productMatch;
        } catch {
          return false;
        }
      });
      if (matches.length === 1) {
        return matches[0];
      }
      if (matches.length > 1) {
        return null;
      }
    }

    if (availablePorts.length === 1) {
      return availablePorts[0];
    }

    return null;
  }

  /**
   * Finds a single unambiguous candidate device that matches the given connecting SerialPort.
   * Returns null if multiple candidate devices share the same VID/PID.
   */
  findMatchingDevice<T extends { metadata?: DeviceMetadata }>(
    port: SerialPort,
    candidates: readonly T[],
  ): T | null {
    if (candidates.length === 0 || this.isPortInUse(port)) {
      return null;
    }

    let portInfo: SerialPortInfo | undefined;
    try {
      portInfo = port.getInfo();
    } catch {
      portInfo = undefined;
    }

    if (portInfo?.usbVendorId !== undefined) {
      const matches = candidates.filter(
        (c) =>
          c.metadata?.usbVendorId === portInfo?.usbVendorId &&
          (c.metadata?.usbProductId === undefined ||
            c.metadata?.usbProductId === portInfo?.usbProductId),
      );
      if (matches.length === 1) {
        return matches[0];
      }
      if (matches.length > 1) {
        return null;
      }
    }

    if (candidates.length === 1) {
      return candidates[0];
    }

    return null;
  }

  /**
   * Instantiates a WebSerialTransport wrapping the selected SerialPort (or unbound when port is null).
   */
  createTransport(
    port: SerialPort | null,
    config: SerialConfig = DEFAULT_SERIAL_CONFIG,
    initialMetadata?: DeviceMetadata,
  ): DeviceTransport {
    return new WebSerialTransport(port, config, this, initialMetadata);
  }
}
