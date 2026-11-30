import { defineDashboardExtension } from '@vendure/dashboard';

import { SoundboxPage } from './soundbox-page';

defineDashboardExtension({
    routes: [
        {
            path: '/soundbox',
            loader: () => ({ breadcrumb: 'Soundbox' }),
            navMenuItem: {
                sectionId: 'sales',
                id: 'payment-soundbox',
                title: 'Soundbox',
                url: '/soundbox',
                requiresPermission: 'ReceivePaymentAnnouncements',
            },
            component: () => <SoundboxPage />,
        },
    ],
});
