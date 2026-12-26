Pod::Spec.new do |s|
  s.name           = 'MomoEdgeFadeNative'
  s.version        = '1.0.0'
  s.summary        = 'A container whose top and bottom edges fade to transparent.'
  s.description    = 'React Native cannot mask a view with a gradient. This view masks its children ' \
                     'with one, so a list that is cut off thins out over the blurred home behind it ' \
                     'without a seam, whatever background the person chose.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,mm,swift}'
end
