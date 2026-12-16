---
tags: [meeting]
---
# Weekly Sync - Mobile App

## Key Points
- Login screen redesign is complete and crash rate dropped to 0.6%.
- Push notifications are currently blocked by an Android build failure.
- Version 2.4 is scheduled to ship on January 15, 2027.

Date: 2026-12-10
Attendees: Alice, Ben, Chen, Dana

## Status
- The login screen redesign is finished and in code review.
- Push notifications are blocked: the Android build fails on API level 35.
- The crash rate dropped from 1.8% to 0.6% after the image cache fix.

## Decisions
- We will ship version 2.4 on January 15, 2027.
- Dark mode moves to version 2.5.
- Ben is responsible for the Android build fix.

## Action items
- [ ] Ben: fix the Android API 35 build by December 17.
- [ ] Dana: write the release notes for 2.4.
- [ ] Chen: add crash rate alerts to the dashboard.