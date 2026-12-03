export interface AssignedSectionAccess {
  role: string | null;
  callerProfileId: string | null;
  assignmentFacultyProfileId: string | null;
  hasActiveSectionMapping: boolean;
}

export const canManageAssignedSection = ({
  role,
  callerProfileId,
  assignmentFacultyProfileId,
  hasActiveSectionMapping,
}: AssignedSectionAccess): boolean => {
  if (role === "admin") return true;
  return role === "faculty" && Boolean(callerProfileId) &&
    callerProfileId === assignmentFacultyProfileId && hasActiveSectionMapping;
};

export const escapeNotificationHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[character] ?? character));