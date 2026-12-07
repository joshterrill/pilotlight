/**
 * Instance IDs come from deployment config; no caller-supplied ID ever reaches the SDK. Nothing here ever
 * terminates, launches or force-stops.
 */
import { DescribeInstancesCommand, EC2Client, StartInstancesCommand, StopInstancesCommand } from "@aws-sdk/client-ec2";
import type { Ec2State } from "@lab/contracts";
import { type Ec2, Ec2Error, type Ec2ErrorCode, type InstanceObservation, type Role } from "./types.ts";

const STATES: readonly Ec2State[] = ["pending", "running", "stopping", "stopped", "shutting-down", "terminated"];
const ERROR_CODES: Record<string, Ec2ErrorCode> = {
  InsufficientInstanceCapacity: "capacity_unavailable",
  Unsupported: "capacity_unavailable",
  VcpuLimitExceeded: "quota_exceeded",
  InstanceLimitExceeded: "quota_exceeded",
  UnauthorizedOperation: "not_authorized",
  AuthFailure: "not_authorized",
  IncorrectInstanceState: "incorrect_state",
};

export class AwsEc2 implements Ec2 {
  private readonly client: EC2Client;

  constructor(
    region: string,
    private readonly ids: { gpu: string; worker: string | null },
  ) {
    this.client = new EC2Client({ region, maxAttempts: 3 });
  }

  async describe(role: Role): Promise<InstanceObservation> {
    const id = role === "gpu" ? this.ids.gpu : this.ids.worker;
    if (!id) return { instanceId: null, instanceType: null, availabilityZone: null, privateIp: null, state: "unknown", launchTime: null };
    const result = await this.client.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
    const instance = result.Reservations?.[0]?.Instances?.[0];
    const state = instance?.State?.Name as Ec2State | undefined;
    return {
      instanceId: id,
      instanceType: instance?.InstanceType ?? null,
      availabilityZone: instance?.Placement?.AvailabilityZone ?? null,
      privateIp: instance?.PrivateIpAddress ?? null,
      state: state && STATES.includes(state) ? state : "unknown",
      launchTime: instance?.LaunchTime ? instance.LaunchTime.toISOString().replace(/\.\d{3}Z$/, "Z") : null,
    };
  }

  async startGpu(): Promise<void> {
    await this.send(new StartInstancesCommand({ InstanceIds: [this.ids.gpu] }));
  }

  async stopGpu(): Promise<void> {
    await this.send(new StopInstancesCommand({ InstanceIds: [this.ids.gpu] }));
  }

  private async send(command: StartInstancesCommand | StopInstancesCommand): Promise<void> {
    try {
      await this.client.send(command as StartInstancesCommand);
    } catch (error) {
      const name = (error as { name?: string }).name ?? "";
      throw new Ec2Error(ERROR_CODES[name] ?? "aws_error", `${name || "AWS error"}: ${(error as Error).message}`);
    }
  }
}
