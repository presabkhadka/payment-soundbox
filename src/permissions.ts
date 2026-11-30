import { PermissionDefinition } from '@vendure/core';

/**
 * Allows an administrator (or a dedicated POS role) to receive and play payment announcements for the
 * channels the role is assigned to.
 */
export const receivePaymentAnnouncementsPermission = new PermissionDefinition({
    name: 'ReceivePaymentAnnouncements',
    description: 'Allows receiving and playing spoken payment announcements',
});
