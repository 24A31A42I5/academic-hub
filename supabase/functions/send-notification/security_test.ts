import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { canManageAssignedSection, escapeNotificationHtml } from "../_shared/security/authorization.ts";

Deno.test("an administrator can manage assigned-section notifications", () => {
  assertEquals(canManageAssignedSection({
    role: "admin",
    callerProfileId: "admin-profile",
    assignmentFacultyProfileId: "faculty-profile",
    hasActiveSectionMapping: false,
  }), true);
});

Deno.test("faculty access requires assignment ownership and an active section mapping", () => {
  const assignedFaculty = {
    role: "faculty",
    callerProfileId: "faculty-profile",
    assignmentFacultyProfileId: "faculty-profile",
    hasActiveSectionMapping: true,
  };
  assertEquals(canManageAssignedSection(assignedFaculty), true);
  assertEquals(canManageAssignedSection({ ...assignedFaculty, hasActiveSectionMapping: false }), false);
  assertEquals(canManageAssignedSection({ ...assignedFaculty, assignmentFacultyProfileId: "other-profile" }), false);
  assertEquals(canManageAssignedSection({ ...assignedFaculty, role: "student" }), false);
});

Deno.test("notification content is escaped before it is inserted into email markup", () => {
  assertEquals(escapeNotificationHtml("<img src=x onerror='run()'>&"), "&lt;img src=x onerror=&#39;run()&#39;&gt;&amp;");
});