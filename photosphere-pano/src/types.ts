export interface Attitude {
  heading: number;
  alpha: number;
  beta: number;
  gamma: number;
  compass: number | null;
  accuracy: number | null;
  rotationRate: [number, number, number] | null;
  acceleration: [number, number, number] | null;
  timestamp: number;
}

export interface TargetNode {
  index: number;
  yaw: number;
  pitch: number;
  captured: boolean;
}

export interface ShotMeta {
  id: string;
  sessionId: string;
  nodeIndex: number;
  timestamp: number;
  /** Pose at shutter press. Integer values are the raw alpha/beta/gamma. */
  attitude: Attitude;
  /**
   * Interface rotation at the shutter (counter-clockwise degrees, 0/90/180/
   * 270). The still is oriented with the interface, not the raw device, so
   * stitching needs it to line the photo up with the recorded pose.
   */
  screenAngle?: number;
  deviceId: string;
  width: number;
  height: number;
}

export interface Shot {
  meta: ShotMeta;
  blob: Blob;
}

export interface CaptureSession {
  id: string;
  startedAt: number;
  total: number;
  captured: number;
  finished: boolean;
}

export interface CameraInfo {
  deviceId: string;
  label: string;
  groupId: string;
}
