import { describe, expect, test } from "vitest";
import { classifyAddress, hostAddress } from "./address.ts";

describe("classifyAddress", () => {
  test.each([
    ["169.254.169.254", "never"],
    ["0.0.0.0", "never"],
    ["0.1.2.3", "never"],
    ["224.0.0.1", "never"],
    ["239.255.255.250", "never"],
    ["255.255.255.255", "never"],
    ["::", "never"],
    ["fe80::1", "never"],
    ["ff02::1", "never"],
    ["fd00:ec2::254", "never"],
    // Metadata behind IPv4-mapped, NAT64 and 6to4 forms.
    ["::ffff:169.254.169.254", "never"],
    ["::ffff:a9fe:a9fe", "never"],
    ["64:ff9b::a9fe:a9fe", "never"],
    ["64:ff9b::169.254.169.254", "never"],
    ["2002:a9fe:a9fe::1", "never"],
    ["10.0.0.1", "private"],
    ["127.0.0.1", "private"],
    ["172.16.5.4", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "private"],
    ["::1", "private"],
    ["fd12:3456::1", "private"],
    ["::ffff:10.0.0.1", "private"],
    ["64:ff9b::a00:1", "private"],
    ["8.8.8.8", "public"],
    ["172.32.0.1", "public"],
    ["2606:4700:4700::1111", "public"],
    ["64:ff9b::808:808", "public"],
  ])("%s is %s", (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });

  test("a name or a bracketed address is not an address", () => {
    expect(classifyAddress("localhost")).toBeNull();
    expect(classifyAddress("[::1]")).toBeNull();
  });
});

describe("hostAddress", () => {
  test("strips the brackets of an IPv6 host; a name is not an address", () => {
    expect(hostAddress("[::1]")).toBe("::1");
    expect(hostAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(hostAddress("agent.example.com")).toBeNull();
  });
});
